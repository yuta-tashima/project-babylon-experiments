use std::io::{self, Read, Write};
use std::process::ExitCode;

fn discount() -> Option<()> {
    let mut request = String::new();
    io::stdin().lock().take(64).read_to_string(&mut request).ok()?;
    let amount = request.strip_prefix("BABYLON-ORDER 1 discount ")?.strip_suffix('\n')?;
    if amount.is_empty() || !amount.bytes().all(|byte| byte.is_ascii_digit())
        || (amount.len() > 1 && amount.starts_with('0'))
    {
        return None;
    }
    let cents = amount.parse::<u32>().ok()?;
    if cents > 100_000_000 {
        return None;
    }
    let mut out = io::stdout().lock();
    writeln!(out, "BABYLON-ORDER 1 discount {}", cents - cents / 5).ok()?;
    out.flush().ok()
}

fn main() -> ExitCode {
    if discount().is_some() { ExitCode::SUCCESS } else { ExitCode::FAILURE }
}
