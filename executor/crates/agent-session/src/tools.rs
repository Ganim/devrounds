//! The tool executor seam: the session loop hands every tool call to a
//! [`ToolExecutor`] and only sees its output. The host one (`host.rs`) runs
//! them in the run's checkout; P6-T03 adds one that runs them inside the run's
//! container (`podman exec`), so a hostile tool call reaches the workspace and
//! nothing the session holds (the model credential, the transcript).

use std::path::{Component, Path, PathBuf};

use async_trait::async_trait;
use devrounds_core::DrError;
use serde_json::{Value, json};

/// A tool as the model sees it: its name, what it does and its input as a
/// JSON schema.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolDef {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub input: Value,
}

/// What goes back to the model. `is_error` makes the call's `tool_result`
/// event `error`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolOutput {
    pub output: String,
    pub is_error: bool,
}

impl ToolOutput {
    pub fn ok(output: impl Into<String>) -> Self {
        Self {
            output: output.into(),
            is_error: false,
        }
    }

    pub fn error(output: impl Into<String>) -> Self {
        Self {
            output: output.into(),
            is_error: true,
        }
    }

    /// A refusal as the executor prints any error, so the model and the log
    /// read the same code.
    pub fn refused(error: &DrError) -> Self {
        Self::error(format!("{error}\nsee docs/errors.md"))
    }
}

#[async_trait]
pub trait ToolExecutor: Send + Sync {
    /// Runs one call. Never fails the session: every problem, a refusal
    /// included, is an error output the model reads and can react to.
    async fn execute(&self, call: &ToolCall) -> ToolOutput;
}

/// Every tool DevRounds implements. A session gets the ones its spec names.
pub fn catalog() -> Vec<ToolDef> {
    let path = json!({ "type": "string", "description": "Relative to the checkout root." });
    vec![
        ToolDef {
            name: "shell",
            description: "Run a POSIX shell command in the checkout root. Returns the exit code and the combined output.",
            input_schema: json!({
                "type": "object",
                "properties": { "command": { "type": "string" } },
                "required": ["command"],
            }),
        },
        ToolDef {
            name: "read_file",
            description: "Read a text file of the checkout.",
            input_schema: json!({
                "type": "object", "properties": { "path": path }, "required": ["path"],
            }),
        },
        ToolDef {
            name: "write_file",
            description: "Write a text file of the checkout, creating it and its directories if needed.",
            input_schema: json!({
                "type": "object",
                "properties": { "path": path, "content": { "type": "string" } },
                "required": ["path", "content"],
            }),
        },
        ToolDef {
            name: "list_files",
            description: "List a directory of the checkout; directories end with /.",
            input_schema: json!({ "type": "object", "properties": { "path": path } }),
        },
    ]
}

/// The tools of `names`, in catalog order; DR555 naming the first unknown one.
pub fn tool_defs(names: &[String]) -> Result<Vec<ToolDef>, DrError> {
    let all = catalog();
    if let Some(unknown) = names
        .iter()
        .find(|name| !all.iter().any(|tool| tool.name == name.as_str()))
    {
        return Err(DrError::new(
            "DR555",
            json!({ "reason": format!("no DevRounds tool {unknown}") }),
        ));
    }
    Ok(all
        .into_iter()
        .filter(|tool| names.iter().any(|name| name == tool.name))
        .collect())
}

/// The run's checkout, which every path of a filesystem tool must stay in.
#[derive(Debug, Clone)]
pub struct Checkout {
    root: PathBuf,
}

impl Checkout {
    /// `root` canonicalized, so a junction or symlink in a tool's path can be
    /// compared against where the checkout really is.
    pub fn new(root: &Path) -> std::io::Result<Self> {
        Ok(Self {
            root: root.canonicalize()?,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Where `path` (relative to the root, or absolute) points, or DR155 when
    /// that is outside the checkout: `..` past the root, another drive or
    /// directory, or an existing junction or symlink that leads out. A part
    /// that does not exist yet cannot lead anywhere, so only the deepest part
    /// that exists is resolved.
    pub fn resolve(&self, tool: &str, path: &str) -> Result<PathBuf, DrError> {
        let refused = || {
            DrError::new(
                "DR155",
                json!({ "tool": tool, "path": path, "checkout": self.root.display().to_string() }),
            )
        };
        let joined = self.root.join(path);
        let mut normal = PathBuf::new();
        for component in joined.components() {
            match component {
                Component::CurDir => {}
                Component::ParentDir => {
                    if !normal.pop() {
                        return Err(refused());
                    }
                }
                other => normal.push(other),
            }
        }
        let mut existing = normal.as_path();
        while !existing.exists() {
            existing = existing.parent().ok_or_else(refused)?;
        }
        let real = existing.canonicalize().map_err(|_| refused())?;
        let tail = normal.strip_prefix(existing).map_err(|_| refused())?;
        if !real.starts_with(&self.root) {
            return Err(refused());
        }
        // Joining an empty tail would add a separator, which Windows reads as a directory.
        Ok(if tail.as_os_str().is_empty() {
            real
        } else {
            real.join(tail)
        })
    }
}
