//! How a job spec becomes the launch spec of one run. `none` is the only
//! mode in P1: the child runs as the executor's user on the executor's
//! machine, so the environment allowlist is the only thing between it and the
//! executor's secrets.

use std::{collections::BTreeMap, fmt, path::Path};

use devrounds_core::{JobSpec, LaunchSpec, RunOutput};
use devrounds_protocol::SecretEnv;

/// Name of the variable that tells a run which run it is.
pub const RUN_ID_VAR: &str = "DEVROUNDS_RUN_ID";

/// Name of the variable holding the run's directory, with `in/` (feature
/// `run-files`) and `out/` (feature `run-result`) inside.
pub const RUN_DIR_VAR: &str = "DEVROUNDS_RUN_DIR";

/// Variables an agent session process gets from the machine even when its job
/// type does not list them. The session process is the executor itself, so
/// what it needs is the executor's concern, not the job type author's: without
/// `SystemRoot` Winsock cannot load and every DNS lookup fails (os error
/// 11003, F-0017); `windir` is its older alias, still read by system DLLs.
/// Commands keep the bare allowlist: what they need depends on the program.
pub const SESSION_OS_ENV: [&str; 2] = ["SystemRoot", "windir"];

/// Why a run could not be prepared. The run fails before it starts.
#[derive(Debug, PartialEq, Eq)]
pub enum PrepareError {
    /// The machine cannot host the run as specified. `summary` names what is
    /// wrong and carries no environment values.
    Environment { summary: String },
}

impl fmt::Display for PrepareError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Environment { summary } => write!(f, "environment: {summary}"),
        }
    }
}

impl std::error::Error for PrepareError {}

pub trait Isolation {
    /// Builds the launch spec of run `run`, writing output into `run_dir`.
    /// `machine_env` is the executor's own environment; only the names in the
    /// job's allowlist (plus [`SESSION_OS_ENV`] for an agent session) are
    /// copied from it, then the job's `env_set` values,
    /// then the Offer's `secrets`.
    fn prepare(
        &self,
        run: &str,
        job: &JobSpec,
        secrets: &[SecretEnv],
        run_dir: &Path,
        machine_env: &BTreeMap<String, String>,
    ) -> Result<LaunchSpec, PrepareError>;
}

/// No isolation beyond the environment allowlist.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoneIsolation;

impl Isolation for NoneIsolation {
    fn prepare(
        &self,
        run: &str,
        job: &JobSpec,
        secrets: &[SecretEnv],
        run_dir: &Path,
        machine_env: &BTreeMap<String, String>,
    ) -> Result<LaunchSpec, PrepareError> {
        let cwd = Path::new(&job.cwd);
        if !cwd.is_absolute() {
            return Err(PrepareError::Environment {
                summary: format!("working directory {} is not an absolute path", job.cwd),
            });
        }
        if !cwd.is_dir() {
            return Err(PrepareError::Environment {
                summary: format!("working directory {} does not exist", job.cwd),
            });
        }

        // Windows treats variable names case-insensitively, so the job's
        // `path` must find the machine's `Path`; the machine's spelling stays.
        let mut env: BTreeMap<String, String> = machine_env
            .iter()
            .filter(|(name, _)| {
                job.env_allow
                    .iter()
                    .any(|allowed| allowed.eq_ignore_ascii_case(name))
            })
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        if job.agent_session.is_some() {
            for (name, value) in machine_env {
                if SESSION_OS_ENV
                    .iter()
                    .any(|os| os.eq_ignore_ascii_case(name))
                {
                    env.entry(name.clone()).or_insert_with(|| value.clone());
                }
            }
        }
        // A value the job sets wins over the machine's, under the job's
        // spelling: Windows would see `Path` and `PATH` as one variable.
        for (name, value) in &job.env_set {
            set_ignoring_case(&mut env, name, value);
        }
        // The control plane refuses a secret named like an `env_set` entry
        // or the run id; here a secret wins over `env_set` regardless.
        for secret in secrets {
            set_ignoring_case(&mut env, &secret.name, secret.value.expose());
        }
        // Last, so no `env_set` entry in any spelling can replace it.
        set_ignoring_case(&mut env, RUN_ID_VAR, run);
        // Only a run with files or a result needs it, so other runs keep the
        // environment their job type listed.
        if !job.files.is_empty() || job.expect_result {
            set_ignoring_case(&mut env, RUN_DIR_VAR, &run_dir.display().to_string());
        }

        Ok(LaunchSpec {
            program: job.program.clone(),
            args: job.args.clone(),
            cwd: cwd.to_path_buf(),
            env,
            output: RunOutput {
                stdout: run_dir.join("stdout.raw"),
                stderr: run_dir.join("stderr.raw"),
            },
        })
    }
}

/// Inserts `name`, first removing every key equal to it ignoring ASCII case.
fn set_ignoring_case(env: &mut BTreeMap<String, String>, name: &str, value: &str) {
    env.retain(|key, _| !key.eq_ignore_ascii_case(name));
    env.insert(name.to_owned(), value.to_owned());
}
