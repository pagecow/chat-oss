//! The `chatoss launch` model picker — the screen that opens when you run
//! `chatoss launch <cli>` without `--model`.
//!
//! Mirrors `ollama launch`'s interaction: a filterable list of the user's own
//! ChatOSS models, ↑/↓ to move, Enter to pick, Esc to cancel. The list comes
//! from the desktop app's exported catalog (launch-models.json → the local
//! server's GET /launch/models), so it is exactly the models in the ChatOSS
//! model selector, most-recently-used first.
//!
//! 🔴 CLI-ONLY. This module lives in the shared lib (launch.rs is shared by the
//! desktop binary and the `chatoss` binary) but nothing on the app's startup
//! path calls it. Do not wire it into Tauri `setup` — a panic there aborts the
//! whole app (see AGENTS.md golden rule 11).
//!
//! Cross-platform on purpose: crossterm drives the Win32 console on Windows the
//! same way it drives termios on Unix, and when stdin/stdout is NOT a terminal
//! (a pipe, CI, `chatoss launch … < /dev/null`) we fall back to a numbered
//! prompt instead of failing.

use std::io::{IsTerminal, Write};

use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use crossterm::terminal::{disable_raw_mode, enable_raw_mode};
use crossterm::{cursor, queue, style, terminal};

/// One selectable model row.
#[derive(Debug, Clone, PartialEq)]
pub struct PickerItem {
    /// The real ChatOSS model id (what gets sent back to the app).
    pub id: String,
    /// What to show ("glm-5.3-flash:cloud", "GLM 4.7 (My provider)", …).
    pub label: String,
    /// Right-hand group hint ("Ollama", "ChatOSS cloud", a provider label).
    pub provider: String,
}

/// How many rows of the list are visible at once (the rest scrolls).
const VISIBLE: usize = 12;

/// Restores the terminal no matter how the picker exits (Esc, Ctrl-C, an error,
/// or a panic) — a CLI that leaves the tty in raw mode wrecks the user's shell.
struct RawGuard;
impl Drop for RawGuard {
    fn drop(&mut self) {
        let _ = disable_raw_mode();
    }
}

/// Case-insensitive substring match over the label, provider, and raw id, so
/// typing "flash", "cloud", or part of a userkey id all narrow the list.
fn matches(item: &PickerItem, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let needle = needle.to_ascii_lowercase();
    item.label.to_ascii_lowercase().contains(&needle)
        || item.provider.to_ascii_lowercase().contains(&needle)
        || item.id.to_ascii_lowercase().contains(&needle)
}

/// Indices of `items` that match `filter`, in catalog (recent-first) order.
pub fn filtered_indices(items: &[PickerItem], filter: &str) -> Vec<usize> {
    items
        .iter()
        .enumerate()
        .filter(|(_, item)| matches(item, filter))
        .map(|(i, _)| i)
        .collect()
}

/// Keep the highlighted row inside the visible window.
pub fn scroll_offset(cursor: usize, total: usize, visible: usize) -> usize {
    if total <= visible || cursor < visible {
        return 0;
    }
    let max_offset = total.saturating_sub(visible);
    (cursor + 1).saturating_sub(visible).min(max_offset)
}

/// Ask the user to choose a model. `Ok(None)` = cancelled (the caller should
/// exit without launching). Errors only for a terminal that cannot be driven.
pub fn pick_model(title: &str, items: &[PickerItem]) -> Result<Option<usize>, String> {
    if items.is_empty() {
        return Ok(None);
    }
    if items.len() == 1 {
        // Nothing to choose between — don't make the user press Enter.
        return Ok(Some(0));
    }
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return pick_model_plain(title, items);
    }
    match pick_model_interactive(title, items) {
        Ok(choice) => Ok(choice),
        // A terminal we can't put in raw mode (some CI shells, unusual TERMs):
        // degrade to the numbered prompt rather than refusing to launch.
        Err(_) => pick_model_plain(title, items),
    }
}

/// Truncate to `width` columns so a long label can never wrap — a wrapped line
/// would desync the "move up N lines" redraw math and smear the list.
fn fit(text: &str, width: usize) -> String {
    if width == 0 {
        return String::new();
    }
    if text.chars().count() <= width {
        return text.to_string();
    }
    let keep = width.saturating_sub(1);
    let mut out: String = text.chars().take(keep).collect();
    out.push('…');
    out
}

fn pick_model_interactive(title: &str, items: &[PickerItem]) -> Result<Option<usize>, String> {
    enable_raw_mode().map_err(|e| format!("terminal: {e}"))?;
    let _guard = RawGuard;
    let mut out = std::io::stdout();
    let _ = queue!(out, cursor::Hide);

    let mut filter = String::new();
    let mut cursor_idx: usize = 0;
    let mut drawn: u16 = 0;
    let mut result: Option<usize> = None;

    loop {
        let width = terminal::size().map(|(w, _)| w as usize).unwrap_or(80).max(20);
        let visible = items.len().min(VISIBLE);
        let matched = filtered_indices(items, &filter);
        if cursor_idx >= matched.len() {
            cursor_idx = matched.len().saturating_sub(1);
        }
        let offset = scroll_offset(cursor_idx, matched.len(), visible);

        // Rewind over the previous frame, then repaint.
        if drawn > 0 {
            let _ = queue!(out, cursor::MoveToColumn(0), cursor::MoveUp(drawn));
        }
        let _ = queue!(out, terminal::Clear(terminal::ClearType::FromCursorDown));

        let mut lines: u16 = 0;
        let header = if filter.is_empty() {
            format!("{title}: ")
        } else {
            format!("{title}: {filter}")
        };
        let _ = queue!(
            out,
            style::SetAttribute(style::Attribute::Bold),
            style::Print(fit(&header, width)),
            style::SetAttribute(style::Attribute::Reset),
        );
        if filter.is_empty() {
            let _ = queue!(
                out,
                style::SetForegroundColor(style::Color::DarkGrey),
                style::Print("Type to filter…"),
                style::ResetColor,
            );
        }
        let _ = queue!(out, style::Print("\r\n"));
        lines += 1;

        if matched.is_empty() {
            let _ = queue!(
                out,
                style::SetForegroundColor(style::Color::DarkGrey),
                style::Print(fit("  no model matches that filter", width)),
                style::ResetColor,
                style::Print("\r\n"),
            );
            lines += 1;
        }
        for (row, &item_index) in matched.iter().skip(offset).take(visible).enumerate() {
            let item = &items[item_index];
            let selected = offset + row == cursor_idx;
            let marker = if selected { "\u{25B8} " } else { "  " };
            let mut text = format!("{marker}{}", item.label);
            if !item.provider.trim().is_empty() {
                text.push_str(&format!("  ({})", item.provider));
            }
            let text = fit(&text, width);
            if selected {
                let _ = queue!(
                    out,
                    style::SetAttribute(style::Attribute::Bold),
                    style::Print(text),
                    style::SetAttribute(style::Attribute::Reset),
                );
            } else {
                let _ = queue!(out, style::Print(text));
            }
            let _ = queue!(out, style::Print("\r\n"));
            lines += 1;
        }

        let more = matched.len().saturating_sub(offset + visible);
        if more > 0 {
            let _ = queue!(
                out,
                style::SetForegroundColor(style::Color::DarkGrey),
                style::Print(fit(&format!("  … and {more} more"), width)),
                style::ResetColor,
                style::Print("\r\n"),
            );
            lines += 1;
        }
        let _ = queue!(
            out,
            style::SetForegroundColor(style::Color::DarkGrey),
            style::Print(fit("\u{2191}/\u{2193} navigate \u{2022} enter select \u{2022} esc cancel", width)),
            style::ResetColor,
        );
        lines += 1; // the hint line (no trailing newline — cursor rests on it)
        let _ = out.flush();
        drawn = lines.saturating_sub(1);

        // Read one key. Ignore key-release events (Windows reports both).
        let ev = match event::read() {
            Ok(ev) => ev,
            Err(e) => return Err(format!("terminal: {e}")),
        };
        let Event::Key(key) = ev else { continue };
        if key.kind == KeyEventKind::Release {
            continue;
        }
        match key.code {
            KeyCode::Esc => break,
            KeyCode::Char('c' | 'd') if key.modifiers.contains(KeyModifiers::CONTROL) => break,
            KeyCode::Up | KeyCode::BackTab => {
                cursor_idx = cursor_idx.saturating_sub(1);
            }
            KeyCode::Down | KeyCode::Tab => {
                if cursor_idx + 1 < matched.len() {
                    cursor_idx += 1;
                }
            }
            KeyCode::Home => cursor_idx = 0,
            KeyCode::End => cursor_idx = matched.len().saturating_sub(1),
            KeyCode::Enter => {
                if let Some(&index) = matched.get(cursor_idx) {
                    result = Some(index);
                }
                break;
            }
            KeyCode::Backspace => {
                filter.pop();
                cursor_idx = 0;
            }
            KeyCode::Char(ch) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                filter.push(ch);
                cursor_idx = 0;
            }
            _ => {}
        }
    }

    // Wipe the picker frame so only the launch line remains on screen.
    if drawn > 0 {
        let _ = queue!(out, cursor::MoveToColumn(0), cursor::MoveUp(drawn));
    }
    let _ = queue!(
        out,
        terminal::Clear(terminal::ClearType::FromCursorDown),
        cursor::Show
    );
    let _ = out.flush();
    Ok(result)
}

/// Numbered fallback for non-interactive stdin (pipes, CI) or a terminal that
/// refuses raw mode. Reads one line: a number, or blank to take the first.
fn pick_model_plain(title: &str, items: &[PickerItem]) -> Result<Option<usize>, String> {
    println!("{title}");
    for (i, item) in items.iter().enumerate() {
        if item.provider.trim().is_empty() {
            println!("  {:>2}) {}", i + 1, item.label);
        } else {
            println!("  {:>2}) {}  ({})", i + 1, item.label, item.provider);
        }
    }
    print!("Model number [1]: ");
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    if std::io::stdin().read_line(&mut line).is_err() {
        return Ok(Some(0));
    }
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(Some(0));
    }
    match trimmed.parse::<usize>() {
        Ok(n) if n >= 1 && n <= items.len() => Ok(Some(n - 1)),
        _ => Err(format!(
            "\"{trimmed}\" is not one of 1-{}. Re-run and pick a listed number, or pass --model <id>.",
            items.len()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn items() -> Vec<PickerItem> {
        [
            ("glm-5.3-flash:cloud", "glm-5.3-flash:cloud", "Ollama Cloud"),
            ("gemma4:12b", "gemma4:12b", "Ollama"),
            ("anthropic/claude-sonnet-4-5", "Claude Sonnet 4.5", "ChatOSS cloud"),
            ("userkey::p-1::glm-4.7", "GLM 4.7", "My provider"),
        ]
        .iter()
        .map(|(id, label, provider)| PickerItem {
            id: (*id).to_string(),
            label: (*label).to_string(),
            provider: (*provider).to_string(),
        })
        .collect()
    }

    #[test]
    fn empty_filter_keeps_catalog_order() {
        let all = items();
        assert_eq!(filtered_indices(&all, ""), vec![0, 1, 2, 3]);
    }

    #[test]
    fn filter_matches_label_provider_and_raw_id() {
        let all = items();
        // label
        assert_eq!(filtered_indices(&all, "flash"), vec![0]);
        // case-insensitive
        assert_eq!(filtered_indices(&all, "SONNET"), vec![2]);
        // provider name
        assert_eq!(filtered_indices(&all, "my provider"), vec![3]);
        // raw id, even though the label hides it
        assert_eq!(filtered_indices(&all, "userkey"), vec![3]);
        // "cloud" hits the Ollama Cloud provider, the :cloud tag, and ChatOSS cloud
        assert_eq!(filtered_indices(&all, "cloud"), vec![0, 2]);
        // no match is an empty list, not a panic
        assert!(filtered_indices(&all, "zzzz").is_empty());
    }

    // The highlighted row must stay on screen, and the offset must never run
    // past the end (which would render a short, half-empty list).
    #[test]
    fn scroll_offset_keeps_the_cursor_visible() {
        // Everything fits → never scroll.
        assert_eq!(scroll_offset(0, 4, 12), 0);
        assert_eq!(scroll_offset(3, 4, 12), 0);
        // Within the first window → no scroll yet.
        assert_eq!(scroll_offset(2, 20, 5), 0);
        assert_eq!(scroll_offset(4, 20, 5), 0);
        // Past it → scroll by exactly enough to show the cursor.
        assert_eq!(scroll_offset(5, 20, 5), 1);
        assert_eq!(scroll_offset(6, 20, 5), 2);
        // At the very end → clamped so the last window is full.
        assert_eq!(scroll_offset(19, 20, 5), 15);
        // Degenerate inputs stay in range.
        assert_eq!(scroll_offset(0, 0, 5), 0);
    }

    #[test]
    fn fit_truncates_without_wrapping() {
        assert_eq!(fit("short", 10), "short");
        assert_eq!(fit("exactly-10", 10), "exactly-10");
        let cut = fit("a-very-long-model-label", 10);
        assert_eq!(cut.chars().count(), 10, "must not exceed the width");
        assert!(cut.ends_with('…'));
        assert_eq!(fit("anything", 0), "");
        // Multi-byte labels are counted in CHARS, not bytes (a byte-slice would panic).
        let wide = fit("émodèle-très-long", 6);
        assert_eq!(wide.chars().count(), 6);
    }

    // A single model needs no prompt, and an empty catalog is "nothing to pick"
    // rather than an interactive hang — both run with no terminal at all.
    #[test]
    fn trivial_catalogs_short_circuit() {
        assert_eq!(pick_model("t", &[]), Ok(None));
        let one = vec![items().remove(0)];
        assert_eq!(pick_model("t", &one), Ok(Some(0)));
    }
}
