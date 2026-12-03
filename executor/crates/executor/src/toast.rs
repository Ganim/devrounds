//! Feature `notify` (P5-T43): a member notification shown as a native
//! Windows toast, like cx-env's (`cx-env/src/connectors/notify.ts`), so it
//! is a system notification of DevRounds and not one of the browser.
//!
//! The toast runs through Windows PowerShell's WinRT `ToastNotificationManager`
//! under the app id [`APP_ID`], registered under HKCU (DisplayName + IconUri,
//! the route for an unpackaged app) so Windows says "DevRounds" with its badge
//! instead of "Windows PowerShell". The badge is drawn once into the
//! executor's home. The executor runs in the member's interactive session
//! (the scheduled task's logon type), which a toast needs.
//!
//! Best effort: a toast that cannot show is logged by the caller and nothing
//! else happens; the control plane never waits for it.

use devrounds_protocol::Notify;

/// The AppUserModelID the toasts are shown under.
pub const APP_ID: &str = "DevRounds.Executor";

/// Bump to redraw the badge (the file name carries it).
const BADGE_FILE: &str = "brand-v1.png";

/// `url` when a click may open it: https anywhere, http only on this machine
/// (the control plane's loopback). Anything else shows the toast with no
/// click target, so a frame can never make a click run something.
pub fn launch_target(url: &str) -> Option<&str> {
    let allowed = url.starts_with("https://")
        || url.starts_with("http://127.0.0.1:")
        || url.starts_with("http://127.0.0.1/")
        || url.starts_with("http://localhost:")
        || url.starts_with("http://localhost/");
    (allowed && !url.chars().any(char::is_control)).then_some(url)
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            // XML 1.0 refuses most control characters; a line break reads as a space.
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

/// The toast's XML (ToastGeneric): badge, bold title, body, and "Open" when
/// the item has a click target. `{ICON}` is replaced by the badge's file URI.
pub fn toast_xml(notify: &Notify) -> String {
    let target = launch_target(&notify.url);
    let launch = target
        .map(|url| format!(r#" activationType="protocol" launch="{}""#, escape(url)))
        .unwrap_or_default();
    let actions = target
        .map(|url| {
            format!(
                r#"<actions><action content="Open" activationType="protocol" arguments="{}"/></actions>"#,
                escape(url)
            )
        })
        .unwrap_or_default();
    format!(
        r#"<toast{launch}><visual><binding template="ToastGeneric"><image placement="appLogoOverride" hint-crop="circle" src="{{ICON}}"/><text hint-maxLines="1">{}</text><text>{}</text></binding></visual>{actions}</toast>"#,
        escape(&notify.title),
        escape(&notify.body)
    )
}

/// The PowerShell that draws the badge (once), registers [`APP_ID`] and shows
/// `xml`. Every value travels base64 inside single quotes, so nothing in a
/// notification can reach the script as code.
pub fn toast_script(xml: &str, badge_dir: &str) -> String {
    use base64::Engine;
    let b64 = |text: &str| base64::engine::general_purpose::STANDARD.encode(text.as_bytes());
    let text = |name: &str, value: &str| {
        format!(
            "${name} = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{}'))",
            b64(value)
        )
    };
    [
        text("xmlText", xml),
        text("dir", badge_dir),
        format!("$badge = Join-Path $dir '{BADGE_FILE}'"),
        r#"if (-not (Test-Path $badge)) {
  New-Item -ItemType Directory -Force $dir | Out-Null
  Add-Type -AssemblyName System.Drawing
  $b = New-Object System.Drawing.Bitmap 128, 128
  $g = [System.Drawing.Graphics]::FromImage($b)
  $g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml('#5B5BF0'))), 0, 0, 128, 128)
  $sf = New-Object System.Drawing.StringFormat; $sf.Alignment = 'Center'; $sf.LineAlignment = 'Center'
  $font = New-Object System.Drawing.Font('Segoe UI Semibold', 46)
  $g.DrawString('DR', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, 2, 128, 128), $sf)
  $b.Save($badge, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $b.Dispose()
}"#
        .to_owned(),
        format!("$key = 'HKCU:\\Software\\Classes\\AppUserModelId\\{APP_ID}'"),
        "if (-not (Test-Path $key)) { New-Item -Force $key | Out-Null }".to_owned(),
        "Set-ItemProperty $key DisplayName 'DevRounds'".to_owned(),
        "Set-ItemProperty $key IconUri $badge".to_owned(),
        "$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]".to_owned(),
        "$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]".to_owned(),
        "$x = New-Object Windows.Data.Xml.Dom.XmlDocument".to_owned(),
        "$x.LoadXml($xmlText.Replace('{ICON}', ([Uri]$badge).AbsoluteUri))".to_owned(),
        format!(
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($x))"
        ),
    ]
    .join("\n")
}

/// Shows `notify` as a toast; blocking (a hidden PowerShell, about a second).
#[cfg(windows)]
pub fn show(notify: &Notify, badge_dir: &std::path::Path) -> Result<(), devrounds_core::DrError> {
    crate::service::run_powershell(&toast_script(
        &toast_xml(notify),
        &badge_dir.to_string_lossy(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notify(title: &str, body: &str, url: &str) -> Notify {
        Notify {
            id: "x".into(),
            title: title.into(),
            body: body.into(),
            url: url.into(),
        }
    }

    #[test]
    /// Markup in a notification stays text, and only web addresses become a click target.
    fn markup_is_text_and_only_web_urls_launch() {
        let xml = toast_xml(&notify(
            "<b>\"x\"</b>",
            "a & b\nnext",
            "https://devrounds.clickmax.localhost/#/runs/1?a=1&b=2",
        ));
        assert!(xml.contains("<text hint-maxLines=\"1\">&lt;b&gt;&quot;x&quot;&lt;/b&gt;</text>"));
        assert!(xml.contains("<text>a &amp; b next</text>"));
        assert!(
            xml.contains(r#"launch="https://devrounds.clickmax.localhost/#/runs/1?a=1&amp;b=2""#)
        );
        for url in [
            "file:///C:/Windows/System32/calc.exe",
            "ms-settings:",
            "http://example.com/",
            "javascript:x",
        ] {
            let xml = toast_xml(&notify("t", "b", url));
            assert!(!xml.contains("launch="), "{url}");
            assert!(!xml.contains("<action"), "{url}");
        }
        assert!(launch_target("http://127.0.0.1:4992/#/notifications").is_some());
    }

    #[test]
    /// A quote in a value cannot end the script's string literal.
    fn values_reach_the_script_only_as_base64() {
        let script = toast_script(
            "<toast>'; Remove-Item C:\\ -Recurse; '</toast>",
            "C:\\home\\'x'\\toast",
        );
        assert!(!script.contains("Remove-Item C:"));
        assert!(!script.contains("'x'"));
    }
}
