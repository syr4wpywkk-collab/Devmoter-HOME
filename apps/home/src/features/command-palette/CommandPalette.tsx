import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { filterCommands, type Command, type CommandGroup } from "./commands.ts";

const GROUPS: CommandGroup[] = ["navigation", "modules", "actions", "preferences"];

export function CommandPalette({ commands, initialQuery, onClose }: { commands: readonly Command[]; initialQuery: string; onClose: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const listId = useId();
  const results = useMemo(() => filterCommands(commands, query), [commands, query]);
  const enabled = results.filter((c) => !c.disabled);

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => setActive(0), [query]);

  const run = (command: Command | undefined) => {
    if (!command || command.disabled) return;
    onClose();
    command.run?.();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((i) => Math.min(i + 1, Math.max(enabled.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(enabled[active]);
    }
  };

  const activeId = enabled[active] ? `${listId}-${enabled[active].id}` : undefined;
  return (
    <dialog ref={dialog} className="dm-palette" aria-label={t("palette.title")} onClose={onClose} onCancel={onClose}
      onClick={(event) => event.target === dialog.current && onClose()}>
      <div className="dm-palette__panel">
        <div className="dm-palette__search">
          <Icon name="search" size={18} />
          <input
            autoFocus
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            placeholder={t("palette.placeholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            spellCheck={false}
            autoComplete="off"
          />
          <kbd>Esc</kbd>
        </div>
        <ul id={listId} role="listbox" className="dm-palette__list" aria-label={t("palette.title")}>
          {results.length === 0 ? <li className="dm-palette__empty">{t("palette.empty")}</li> : null}
          {GROUPS.map((group) => {
            const items = results.filter((c) => c.group === group);
            if (items.length === 0) return null;
            return (
              <li key={group} role="presentation">
                <div className="dm-palette__group">{t(`palette.group.${group}` as MessageKey)}</div>
                <ul role="presentation">
                  {items.map((command) => {
                    const isActive = enabled[active]?.id === command.id;
                    return (
                      <li
                        key={command.id}
                        id={`${listId}-${command.id}`}
                        role="option"
                        aria-selected={isActive}
                        aria-disabled={command.disabled || undefined}
                        className={`dm-palette__item${isActive ? " is-active" : ""}`}
                        onMouseEnter={() => !command.disabled && setActive(enabled.indexOf(command))}
                        onClick={() => run(command)}
                      >
                        <Icon name={command.icon} size={16} />
                        <span>{command.label}</span>
                        {command.hint ? <span className="dm-pill">{command.hint}</span> : null}
                      </li>
                    );
                  })}
                </ul>
              </li>
            );
          })}
        </ul>
      </div>
    </dialog>
  );
}
