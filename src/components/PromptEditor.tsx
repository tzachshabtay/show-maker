import { AtSign, Check, ChevronRight, Search, X } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  PromptReferenceAttachment,
  PromptValue,
  ReferenceOption,
} from "../domain/model";
import { promptReferenceOccurrences } from "../domain/references";
import { IconButton } from "./ui";

interface MentionRange {
  start: number;
  end: number;
  query: string;
}

interface TextPart {
  kind: "text";
  text: string;
  start: number;
  end: number;
}

interface ReferencePart {
  kind: "reference";
  option: ReferenceOption;
  attachment: PromptReferenceAttachment;
  token: string;
  start: number;
  end: number;
}

type PromptPart = TextPart | ReferencePart;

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

function splitPromptIntoParts(
  value: PromptValue,
  options: ReferenceOption[],
): PromptPart[] {
  const occurrences = promptReferenceOccurrences(value, options);
  const parts: PromptPart[] = [];
  let cursor = 0;

  for (const occurrence of occurrences) {
    const { start, end, token, attachment } = occurrence;
    const option = occurrence.option ?? {
      id: attachment.id,
      stableTargetId: attachment.id.replace(/^(slot|text):/u, ""),
      label: attachment.label,
      detail: "Referenced item no longer exists",
      path: ["Unresolved references"],
      mediaKind: "text",
      available: false,
      selectable: false,
      scope: "common",
    } satisfies ReferenceOption;
    if (start > cursor) {
      parts.push({
        kind: "text",
        text: value.text.slice(cursor, start),
        start: cursor,
        end: start,
      });
    }
    parts.push({ kind: "reference", option, attachment, token, start, end });
    cursor = end;
  }

  if (cursor < value.text.length) {
    parts.push({
      kind: "text",
      text: value.text.slice(cursor),
      start: cursor,
      end: value.text.length,
    });
  }
  return parts;
}

function valueWithAttachments(
  text: string,
  attachments: PromptReferenceAttachment[],
): PromptValue {
  const referenceIds = Array.from(new Set(attachments.map((attachment) => attachment.id)));
  return {
    text,
    referenceIds,
    ...(attachments.length
      ? { referenceAttachments: attachments.map((attachment) => ({ ...attachment })) }
      : {}),
  };
}

function referenceParts(parts: PromptPart[]) {
  return parts.filter((part): part is ReferencePart => part.kind === "reference");
}

function editorReflectsParts(editor: HTMLElement, text: string, parts: PromptPart[]) {
  if (serializedNode(editor) !== text) return false;
  const expected = referenceParts(parts);
  const rendered = [...editor.querySelectorAll<HTMLElement>("[data-reference-token]")];
  if (rendered.length !== expected.length) return false;
  for (const [index, node] of rendered.entries()) {
    const part = expected[index];
    if (!part || !(
      node.dataset.referenceId === part.option.id &&
      node.dataset.referenceToken === part.token &&
      node.dataset.referenceStart === String(part.start) &&
      node.dataset.referenceLabel === part.option.label &&
      node.dataset.referenceSnapshotLabel === part.attachment.label &&
      node.dataset.referenceAvailable === String(part.option.available)
    )) return false;
  }
  return true;
}

function renderPromptParts(editor: HTMLElement, parts: PromptPart[]) {
  const fragment = document.createDocumentFragment();
  for (const part of parts) {
    if (part.kind === "text") {
      fragment.append(document.createTextNode(part.text));
      continue;
    }

    const pill = document.createElement("span");
    pill.className = `prompt-reference-pill ${part.option.available ? "" : "is-unresolved"}`;
    pill.contentEditable = "false";
    pill.dataset.referenceId = part.option.id;
    pill.dataset.referenceToken = part.token;
    pill.dataset.referenceStart = String(part.start);
    pill.dataset.referenceLabel = part.option.label;
    pill.dataset.referenceSnapshotLabel = part.attachment.label;
    pill.dataset.referenceAvailable = String(part.option.available);
    pill.setAttribute("role", "group");
    pill.setAttribute("aria-label", `Reference: ${part.option.label}`);
    pill.title = part.option.label;

    const atSign = document.createElement("span");
    atSign.className = "prompt-reference-pill__at";
    atSign.setAttribute("aria-hidden", "true");
    atSign.textContent = "@";
    pill.append(atSign);

    const label = document.createElement("span");
    label.className = "prompt-reference-pill__label";
    label.dir = "auto";
    label.textContent = part.option.label;
    pill.append(label);

    if (!part.option.available) {
      const status = document.createElement("span");
      status.className = "prompt-reference-pill__status";
      status.textContent = "unresolved";
      pill.append(status);
    }

    const remove = document.createElement("button");
    remove.type = "button";
    remove.contentEditable = "false";
    remove.dataset.removeReference = "true";
    remove.dataset.referenceId = part.option.id;
    remove.dataset.referenceStart = String(part.start);
    remove.dataset.referenceSnapshotLabel = part.attachment.label;
    remove.setAttribute("aria-label", `Remove reference ${part.option.label}`);
    remove.textContent = "×";
    pill.append(remove);
    fragment.append(pill);
  }
  editor.replaceChildren(fragment);
}

function serializedNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
    return "";
  }
  if (node instanceof HTMLElement) {
    const token = node.dataset.referenceToken;
    if (token !== undefined) return token;
    if (node.tagName === "BR") return "\n";
  }
  return [...node.childNodes].map(serializedNode).join("");
}

function caretOffset(editor: HTMLElement) {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return serializedNode(editor).length;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.startContainer)) return serializedNode(editor).length;
  const beforeCaret = range.cloneRange();
  beforeCaret.setStart(editor, 0);
  return serializedNode(beforeCaret.cloneContents()).length;
}

function setCaretOffset(editor: HTMLElement, requestedOffset: number) {
  const selection = window.getSelection();
  if (!selection) return;
  const offset = Math.max(0, requestedOffset);
  const range = document.createRange();
  let consumed = 0;
  let placed = false;

  const visit = (node: Node) => {
    if (placed) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const length = node.nodeValue?.length ?? 0;
      if (offset <= consumed + length) {
        range.setStart(node, Math.max(0, offset - consumed));
        placed = true;
      } else {
        consumed += length;
      }
      return;
    }
    if (!(node instanceof HTMLElement)) {
      for (const child of node.childNodes) visit(child);
      return;
    }
    const token = node.dataset.referenceToken;
    if (token !== undefined) {
      if (offset <= consumed) {
        range.setStartBefore(node);
        placed = true;
      } else if (offset <= consumed + token.length) {
        range.setStartAfter(node);
        placed = true;
      }
      consumed += token.length;
      return;
    }
    if (node.tagName === "BR") {
      if (offset <= consumed) {
        range.setStartBefore(node);
        placed = true;
      } else {
        consumed += 1;
      }
      return;
    }
    for (const child of node.childNodes) visit(child);
  };

  for (const child of editor.childNodes) visit(child);
  if (!placed) range.setStart(editor, editor.childNodes.length);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function selectionOffsets(editor: HTMLElement) {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return undefined;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) {
    return undefined;
  }
  const beforeStart = range.cloneRange();
  beforeStart.setStart(editor, 0);
  beforeStart.setEnd(range.startContainer, range.startOffset);
  const beforeEnd = range.cloneRange();
  beforeEnd.setStart(editor, 0);
  beforeEnd.setEnd(range.endContainer, range.endOffset);
  return {
    start: serializedNode(beforeStart.cloneContents()).length,
    end: serializedNode(beforeEnd.cloneContents()).length,
    collapsed: range.collapsed,
  };
}

function insertPlainText(editor: HTMLElement, text: string) {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.startContainer)) return;
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function withoutReference(
  value: PromptValue,
  parts: PromptPart[],
  part: ReferencePart,
) {
  let before = value.text.slice(0, part.start);
  let after = value.text.slice(part.end);
  if ((before.length === 0 || /\s$/u.test(before)) && /^[ \t]/u.test(after)) {
    after = after.slice(1);
  } else if (/\s$/u.test(before) && /^[.,!?;:…)}\]،؟]/u.test(after)) {
    before = before.slice(0, -1);
  }
  const text = `${before}${after}`;
  const attachments = referenceParts(parts)
    .filter((candidate) => candidate !== part)
    .map((candidate) => candidate.attachment);
  return {
    next: valueWithAttachments(text, attachments),
    caret: before.length,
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
  const editorRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const pendingCaretRef = useRef<number | undefined>(undefined);
  const labelId = useId();
  const hintId = useId();
  const explorerId = useId();
  const [mention, setMention] = useState<MentionRange>();
  const [activeIndex, setActiveIndex] = useState(0);

  const parts = useMemo(() => splitPromptIntoParts(value, options), [options, value]);
  const filtered = useMemo(() => {
    const query = mention?.query.trim().toLowerCase() ?? "";
    return options
      .filter((option) => {
        if (option.selectable === false) return false;
        if (!query) return true;
        const haystack = [...option.path, option.label, option.detail].join(" ").toLowerCase();
        return haystack.includes(query);
      })
      .slice(0, 14);
  }, [mention?.query, options]);

  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return;
    if (editorReflectsParts(editor, value.text, parts)) {
      // Native editing already left the caret in the right place. Do not let
      // that now-stale offset steal focus during a later external update.
      pendingCaretRef.current = undefined;
      return;
    }

    const activeElement = document.activeElement;
    const editorWasFocused = activeElement === editor;
    const focusedRemoval = activeElement instanceof HTMLElement
      ? activeElement.closest<HTMLButtonElement>("[data-remove-reference]")
      : null;
    const focusedRemovalKey = focusedRemoval
      ? `${focusedRemoval.dataset.referenceId}:${focusedRemoval.dataset.referenceStart}`
      : undefined;
    const caret = pendingCaretRef.current ?? (editorWasFocused ? caretOffset(editor) : undefined);

    renderPromptParts(editor, parts);

    if (caret !== undefined) {
      editor.focus();
      setCaretOffset(editor, Math.min(caret, value.text.length));
      pendingCaretRef.current = undefined;
      return;
    }
    if (focusedRemovalKey) {
      const replacement = [...editor.querySelectorAll<HTMLButtonElement>("[data-remove-reference]")]
        .find((button) =>
          `${button.dataset.referenceId}:${button.dataset.referenceStart}` === focusedRemovalKey,
        );
      replacement?.focus();
    }
  }, [parts, value.text]);

  const updateMention = (text: string, caret: number) => {
    const next = mentionAtCaret(text, caret);
    setMention(next);
    setActiveIndex(0);
  };

  const commitEditor = () => {
    const editor = editorRef.current;
    if (!editor || isComposingRef.current) return;
    const nextText = serializedNode(editor);
    const nextCaret = caretOffset(editor);
    const attachments = [...editor.querySelectorAll<HTMLElement>("[data-reference-token]")]
      .flatMap((node) => {
        const id = node.dataset.referenceId;
        const label = node.dataset.referenceSnapshotLabel;
        return id && label ? [{ id, label }] : [];
      });
    pendingCaretRef.current = nextCaret;
    onChange(valueWithAttachments(nextText, attachments));
    updateMention(nextText, nextCaret);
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
    const attachments = referenceParts(parts).map((part) => part.attachment);
    const attachmentIndex = referenceParts(parts)
      .filter((part) => part.end <= range.start)
      .length;
    attachments.splice(attachmentIndex, 0, { id: option.id, label: option.label });
    pendingCaretRef.current = nextCaret;
    onChange(valueWithAttachments(nextText, attachments));
    setMention(undefined);
    requestAnimationFrame(() => {
      editorRef.current?.focus();
      if (editorRef.current) setCaretOffset(editorRef.current, nextCaret);
    });
  };

  const removeReference = (part: ReferencePart) => {
    const { next, caret } = withoutReference(value, parts, part);
    pendingCaretRef.current = caret;
    onChange(next);
    setMention(undefined);
    requestAnimationFrame(() => {
      editorRef.current?.focus();
      if (editorRef.current) setCaretOffset(editorRef.current, caret);
      pendingCaretRef.current = undefined;
    });
  };

  const openExplorer = () => {
    const editor = editorRef.current;
    const caret = editor ? caretOffset(editor) : value.text.length;
    const leadingSpace = caret > 0 && !/\s$/u.test(value.text.slice(0, caret)) ? " " : "";
    const mentionStart = caret + leadingSpace.length;
    const nextCaret = mentionStart + 1;
    const nextText = `${value.text.slice(0, caret)}${leadingSpace}@${value.text.slice(caret)}`;
    pendingCaretRef.current = nextCaret;
    onChange({ ...value, text: nextText });
    setMention({ start: mentionStart, end: nextCaret, query: "" });
    setActiveIndex(0);
    requestAnimationFrame(() => {
      editorRef.current?.focus();
      if (editorRef.current) setCaretOffset(editorRef.current, nextCaret);
    });
  };

  const removeWithKeyboard = (key: "Backspace" | "Delete") => {
    const editor = editorRef.current;
    if (!editor) return false;
    const selection = selectionOffsets(editor);
    if (!selection) return false;
    if (!selection.collapsed) {
      const selectedReferences = parts.filter(
        (part): part is ReferencePart =>
          part.kind === "reference" &&
          part.start < selection.end &&
          part.end > selection.start,
      );
      if (!selectedReferences.length) return false;
      const selectedReference = selectedReferences[0];
      if (
        selectedReferences.length === 1 && selectedReference &&
        selection.start === selectedReference.start &&
        selection.end === selectedReference.end
      ) {
        removeReference(selectedReference);
        return true;
      }
      const text = `${value.text.slice(0, selection.start)}${value.text.slice(selection.end)}`;
      const attachments = referenceParts(parts)
        .filter((part) => !selectedReferences.includes(part))
        .map((part) => part.attachment);
      pendingCaretRef.current = selection.start;
      onChange(valueWithAttachments(text, attachments));
      return true;
    }
    const adjacent = parts.find(
      (part): part is ReferencePart =>
        part.kind === "reference" &&
        (key === "Backspace" ? part.end === selection.start : part.start === selection.start),
    );
    if (!adjacent) return false;
    removeReference(adjacent);
    return true;
  };

  return (
    <div className="prompt-field">
      <div className="prompt-field__header">
        <div>
          <span className="field__label" id={labelId}>{label}</span>
          <span className="field__hint field__hint--inline" id={hintId}>{hint}</span>
        </div>
        <IconButton label="Add a reference" onClick={openExplorer} type="button">
          <AtSign size={17} />
        </IconButton>
      </div>
      <div className="prompt-field__editor">
        <div
          ref={editorRef}
          className="prompt-field__input"
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-labelledby={labelId}
          aria-describedby={hintId}
          aria-placeholder={placeholder}
          aria-autocomplete="list"
          aria-expanded={Boolean(mention)}
          aria-controls={mention ? explorerId : undefined}
          aria-activedescendant={mention && filtered[activeIndex]
            ? `${explorerId}-option-${activeIndex}`
            : undefined}
          data-placeholder={placeholder}
          dir="auto"
          style={{ minHeight: `calc(${Math.max(rows, 2)} * 1.55em + 26px)` }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
            commitEditor();
          }}
          onInput={commitEditor}
          onClick={(event) => {
            const removeButton = (event.target as HTMLElement)
              .closest<HTMLButtonElement>("[data-remove-reference]");
            if (removeButton) {
              const start = Number(removeButton.dataset.referenceStart);
              const part = parts.find(
                (candidate): candidate is ReferencePart =>
                  candidate.kind === "reference" &&
                  candidate.option.id === removeButton.dataset.referenceId &&
                  candidate.start === start,
              );
              if (part) removeReference(part);
              return;
            }
            const editor = event.currentTarget;
            updateMention(serializedNode(editor), caretOffset(editor));
          }}
          onPaste={(event) => {
            event.preventDefault();
            insertPlainText(event.currentTarget, event.clipboardData.getData("text/plain"));
            commitEditor();
          }}
          onKeyUp={(event) => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
              updateMention(serializedNode(event.currentTarget), caretOffset(event.currentTarget));
            }
          }}
          onKeyDown={(event) => {
            if ((event.target as HTMLElement).closest("[data-remove-reference]")) return;
            if (mention) {
              if (event.key === "Escape") {
                event.preventDefault();
                setMention(undefined);
                return;
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((index) => Math.min(index + 1, Math.max(filtered.length - 1, 0)));
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((index) => Math.max(index - 1, 0));
                return;
              }
              if (event.key === "Enter" && filtered[activeIndex]) {
                event.preventDefault();
                chooseReference(filtered[activeIndex]);
                return;
              }
            }
            if (event.key === "Backspace" || event.key === "Delete") {
              if (removeWithKeyboard(event.key)) event.preventDefault();
              return;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              insertPlainText(event.currentTarget, "\n");
              commitEditor();
            }
          }}
        />
        {mention ? (
          <div
            className="reference-explorer"
            id={explorerId}
            role="listbox"
            aria-label="References"
          >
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
                    id={`${explorerId}-option-${index}`}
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
                      <strong dir="auto">{option.label}</strong>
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
    </div>
  );
}
