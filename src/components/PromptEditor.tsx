import { AtSign, Check, ChevronRight, Search, Unlink, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { PromptValue, ReferenceOption } from "../domain/model";
import { IconButton } from "./ui";

interface MentionRange {
  start: number;
  end: number;
  query: string;
}

function mentionAtCaret(value: string, caret: number): MentionRange | undefined {
  const before = value.slice(0, caret);
  const match = before.match(/(?:^|\s)@([^@\n]*)$/);
  if (!match || match.index === undefined) return undefined;
  const prefixOffset = match[0].startsWith("@") ? 0 : 1;
  return {
    start: match.index + prefixOffset,
    end: caret,
    query: match[1] ?? "",
  };
}

export function PromptEditor({
  value,
  onChange,
  options,
  placeholder,
  rows = 5,
  label = "Prompt",
  hint = "Type @ to add a reusable reference.",
}: {
  value: PromptValue;
  onChange: (value: PromptValue) => void;
  options: ReferenceOption[];
  placeholder?: string;
  rows?: number;
  label?: string;
  hint?: string;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [mention, setMention] = useState<MentionRange>();
  const [activeIndex, setActiveIndex] = useState(0);

  const filtered = useMemo(() => {
    const query = mention?.query.trim().toLowerCase() ?? "";
    return options
      .filter((option) => {
        if (!query) return true;
        const haystack = [...option.path, option.label, option.detail].join(" ").toLowerCase();
        return haystack.includes(query);
      })
      .slice(0, 14);
  }, [mention?.query, options]);

  const attached = value.referenceIds
    .map((id) => options.find((option) => option.id === id))
    .filter((option): option is ReferenceOption => Boolean(option));

  const updateMention = (text: string, caret: number) => {
    const next = mentionAtCaret(text, caret);
    setMention(next);
    setActiveIndex(0);
  };

  const chooseReference = (option: ReferenceOption) => {
    const range = mention ?? {
      start: value.text.length,
      end: value.text.length,
      query: "",
    };
    const insertion = `@${option.label} `;
    const nextText = `${value.text.slice(0, range.start)}${insertion}${value.text.slice(range.end)}`;
    const nextCaret = range.start + insertion.length;
    onChange({
      text: nextText,
      referenceIds: value.referenceIds.includes(option.id)
        ? value.referenceIds
        : [...value.referenceIds, option.id],
    });
    setMention(undefined);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const openExplorer = () => {
    const textarea = textareaRef.current;
    const caret = textarea?.selectionStart ?? value.text.length;
    const nextText = `${value.text.slice(0, caret)}@${value.text.slice(caret)}`;
    onChange({ ...value, text: nextText });
    setMention({ start: caret, end: caret + 1, query: "" });
    setActiveIndex(0);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(caret + 1, caret + 1);
    });
  };

  return (
    <div className="prompt-field">
      <div className="prompt-field__header">
        <div>
          <span className="field__label">{label}</span>
          <span className="field__hint field__hint--inline">{hint}</span>
        </div>
        <IconButton label="Add a reference" onClick={openExplorer} type="button">
          <AtSign size={17} />
        </IconButton>
      </div>
      <div className="prompt-field__editor">
        <textarea
          ref={textareaRef}
          className="text-area"
          dir="auto"
          value={value.text}
          rows={rows}
          placeholder={placeholder}
          onChange={(event) => {
            onChange({ ...value, text: event.target.value });
            updateMention(event.target.value, event.target.selectionStart);
          }}
          onClick={(event) => {
            const target = event.currentTarget;
            updateMention(target.value, target.selectionStart);
          }}
          onKeyDown={(event) => {
            if (!mention) return;
            if (event.key === "Escape") {
              event.preventDefault();
              setMention(undefined);
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              setActiveIndex((index) => Math.min(index + 1, filtered.length - 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActiveIndex((index) => Math.max(index - 1, 0));
            } else if (event.key === "Enter" && filtered[activeIndex]) {
              event.preventDefault();
              chooseReference(filtered[activeIndex]);
            }
          }}
        />
        {mention ? (
          <div className="reference-explorer" role="listbox" aria-label="References">
            <div className="reference-explorer__search">
              <Search size={14} />
              <span>{mention.query ? `Matching “${mention.query}”` : "Choose a reference"}</span>
              <button type="button" aria-label="Close references" onClick={() => setMention(undefined)}>
                <X size={14} />
              </button>
            </div>
            <div className="reference-explorer__results">
              {filtered.length ? (
                filtered.map((option, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === activeIndex}
                    className={`reference-option ${index === activeIndex ? "is-active" : ""}`}
                    key={option.id}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => chooseReference(option)}
                  >
                    <span className={`reference-option__status ${option.available ? "is-ready" : ""}`} />
                    <span className="reference-option__copy">
                      <span className="reference-option__path">
                        {option.path.map((part, pathIndex) => (
                          <span key={`${part}-${pathIndex}`}>
                            {pathIndex > 0 ? <ChevronRight size={10} /> : null}
                            {part}
                          </span>
                        ))}
                      </span>
                      <strong>{option.label}</strong>
                      <small>{option.detail}</small>
                    </span>
                    {value.referenceIds.includes(option.id) ? <Check size={15} /> : null}
                  </button>
                ))
              ) : (
                <div className="reference-explorer__empty">No compatible references found.</div>
              )}
            </div>
            <div className="reference-explorer__footer">
              <span>↑↓ Navigate</span><span>↵ Select</span><span>Esc Close</span>
            </div>
          </div>
        ) : null}
      </div>
      {attached.length ? (
        <div className="reference-chips" aria-label="Attached references">
          {attached.map((option) => (
            <span className={`reference-chip ${option.available ? "" : "is-unresolved"}`} key={option.id}>
              <AtSign size={12} />
              {option.label}
              {!option.available ? <em>unresolved</em> : null}
              <button
                type="button"
                aria-label={`Remove ${option.label}`}
                onClick={() =>
                  onChange({
                    ...value,
                    referenceIds: value.referenceIds.filter((id) => id !== option.id),
                  })
                }
              >
                <Unlink size={12} />
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
