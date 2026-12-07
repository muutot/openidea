//! Example plugin for the API 1.22 \`ui.pick-at\` host function.
//!
//! Runs from an editor command: finds the caret line's path and 0-based line,
//! asks the IDE to show its native list popup anchored there, then handles the
//! returned key itself. No command contribution is needed per popup row.

use openidea_plugin::{Error, Invocation, NotificationLevel, PickItem, Plugin, host, register_plugin};

#[derive(Default)]
struct LineActions;

impl Plugin for LineActions {
    fn run_command(&mut self, id: &str, ctx: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        if id != "line-actions" {
            return Err(Error::NotFound(id.into()));
        }
        let editor = ctx.editor().ok_or("Line Actions needs a focused editor")?;
        let path = editor.path();
        let line = editor.selections()?.first().map_or(0, |r| r.start.line);
        let items = [
            PickItem::new("copy", "Copy line").description("to the clipboard"),
            PickItem::new("upper", "Upper-case line").description("in place"),
            PickItem::new("comment", "Toggle comment").description("on this line"),
        ];
        let chosen = host::pick_at("Line actions", &path, line, &items)?;
        match chosen {
            Some(key) => {
                host::notify(NotificationLevel::Info, "Line Actions", &format!("Chosen: {key}"));
                Ok(Some(key))
            }
            None => Ok(None),
        }
    }
}

register_plugin!(LineActions);
