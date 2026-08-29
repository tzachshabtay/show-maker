// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PromptValue, ReferenceOption } from "../domain/model";
import { PromptEditor } from "./PromptEditor";

const dog: ReferenceOption = {
  id: "slot:dog",
  stableTargetId: "dog",
  label: "Dog",
  detail: "Selected image",
  path: ["Common", "Characters", "Dog"],
  mediaKind: "image",
  available: true,
  scope: "common",
};

const hebrewDog: ReferenceOption = {
  ...dog,
  id: "slot:hebrew-dog",
  stableTargetId: "hebrew-dog",
  label: "כלב",
};

function Harness({
  initial,
  options = [dog],
}: {
  initial: PromptValue;
  options?: ReferenceOption[];
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <PromptEditor value={value} onChange={setValue} options={options} placeholder="Describe it" />
      <button type="button" data-testid="external-reset" onClick={() => setValue(initial)}>
        Undo externally
      </button>
      <output data-testid="value">{JSON.stringify(value)}</output>
    </>
  );
}

function readValue(container: HTMLElement): PromptValue {
  const output = container.querySelector<HTMLOutputElement>("[data-testid='value']");
  return JSON.parse(output?.textContent ?? "{}") as PromptValue;
}

function placeCaret(editor: HTMLElement, childOffset: number) {
  const range = document.createRange();
  range.setStart(editor, childOffset);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

describe("PromptEditor reference pills", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function render(initial: PromptValue, options?: ReferenceOption[]) {
    await act(async () => root.render(<Harness initial={initial} options={options} />));
    return container.querySelector<HTMLElement>("[role='textbox']")!;
  }

  it("renders an attached token inline and removes its text and ID with the x", async () => {
    await render({ text: "Meet @Dog now", referenceIds: [dog.id] });
    const pill = container.querySelector<HTMLElement>(".prompt-reference-pill");
    expect(pill?.textContent).toContain("Dog");
    expect(pill?.closest("[role='textbox']")).not.toBeNull();

    await act(async () => {
      pill?.querySelector<HTMLButtonElement>("button")?.click();
    });

    expect(readValue(container)).toEqual({ text: "Meet now", referenceIds: [] });
    expect(container.querySelector(".prompt-reference-pill")).toBeNull();
  });

  it.each([
    ["Backspace", 2],
    ["Delete", 1],
  ])("removes an adjacent pill with %s", async (key, childOffset) => {
    const editor = await render({ text: "Meet @Dog now", referenceIds: [dog.id] });
    editor.focus();
    placeCaret(editor, childOffset as number);

    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });

    expect(readValue(container)).toEqual({ text: "Meet now", referenceIds: [] });
  });

  it("removes a selected pill atomically", async () => {
    const editor = await render({ text: "Meet @Dog now", referenceIds: [dog.id] });
    const pill = container.querySelector<HTMLElement>(".prompt-reference-pill")!;
    const range = document.createRange();
    range.selectNode(pill);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Backspace",
        bubbles: true,
        cancelable: true,
      }));
    });

    expect(readValue(container)).toEqual({ text: "Meet now", referenceIds: [] });
  });

  it("keeps RTL input automatic and preserves a pill while nearby text is edited", async () => {
    const editor = await render(
      { text: "הכלב @כלב רץ", referenceIds: [hebrewDog.id] },
      [hebrewDog],
    );
    expect(editor.getAttribute("dir")).toBe("auto");
    expect(editor.getAttribute("aria-multiline")).toBe("true");
    expect(container.querySelector(".prompt-reference-pill")?.textContent).toContain("כלב");

    const firstText = editor.firstChild;
    await act(async () => {
      if (firstText) firstText.nodeValue = "החתול ";
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    });

    expect(readValue(container)).toEqual({
      text: "החתול @כלב רץ",
      referenceIds: [hebrewDog.id],
      referenceAttachments: [{ id: hebrewDog.id, label: hebrewDog.label }],
    });
  });

  it("turns a reference chosen from the @ explorer into an inline pill", async () => {
    const editor = await render({ text: "Look ", referenceIds: [] });
    editor.focus();
    const text = editor.firstChild!;
    const range = document.createRange();
    range.setStart(text, text.nodeValue?.length ?? 0);
    range.collapse(true);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Add a reference']")?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[role='option']")?.click();
    });

    expect(readValue(container)).toEqual({
      text: "Look @Dog ",
      referenceIds: [dog.id],
      referenceAttachments: [{ id: dog.id, label: dog.label }],
    });
    expect(container.querySelector("[role='textbox'] .prompt-reference-pill")).not.toBeNull();
  });

  it("shows the current label after a rename while preserving and removing the captured token", async () => {
    const renamedDog = { ...dog, label: "Captain Dog" };
    await render({
      text: "Meet @Dog now",
      referenceIds: [dog.id],
      referenceAttachments: [{ id: dog.id, label: "Dog" }],
    }, [renamedDog]);

    const pill = container.querySelector<HTMLElement>(".prompt-reference-pill")!;
    expect(pill.textContent).toContain("Captain Dog");
    expect(pill.dataset.referenceToken).toBe("@Dog");

    await act(async () => {
      pill.querySelector<HTMLButtonElement>("button")?.click();
    });
    expect(readValue(container)).toEqual({ text: "Meet now", referenceIds: [] });
  });

  it("keeps a deleted target as an unresolved removable tombstone", async () => {
    await render({
      text: "Meet @Dog now",
      referenceIds: [dog.id],
      referenceAttachments: [{ id: dog.id, label: "Dog" }],
    }, []);

    const pill = container.querySelector<HTMLElement>(".prompt-reference-pill")!;
    expect(pill.textContent).toContain("Dog");
    expect(pill.textContent).toContain("unresolved");

    await act(async () => {
      pill.querySelector<HTMLButtonElement>("button")?.click();
    });
    expect(readValue(container)).toEqual({ text: "Meet now", referenceIds: [] });
  });

  it("keeps equal labels and repeated IDs occurrence-safe", async () => {
    const otherDog = { ...dog, id: "slot:other-dog", stableTargetId: "other-dog" };
    await render({
      text: "@Dog and @Dog beside @Dog",
      referenceIds: [dog.id, otherDog.id],
      referenceAttachments: [
        { id: dog.id, label: "Dog" },
        { id: otherDog.id, label: "Dog" },
        { id: dog.id, label: "Dog" },
      ],
    }, [dog, otherDog]);

    const pills = [...container.querySelectorAll<HTMLElement>(".prompt-reference-pill")];
    expect(pills.map((pill) => pill.dataset.referenceId)).toEqual([
      dog.id,
      otherDog.id,
      dog.id,
    ]);

    await act(async () => {
      pills[0]?.querySelector<HTMLButtonElement>("button")?.click();
    });
    expect(readValue(container)).toEqual({
      text: "and @Dog beside @Dog",
      referenceIds: [otherDog.id, dog.id],
      referenceAttachments: [
        { id: otherDog.id, label: "Dog" },
        { id: dog.id, label: "Dog" },
      ],
    });
  });

  it("keeps equal-label attachment identity when a new reference is inserted earlier", async () => {
    const otherDog = { ...dog, id: "slot:other-dog", stableTargetId: "other-dog" };
    const editor = await render({
      text: "Later @Dog",
      referenceIds: [dog.id],
      referenceAttachments: [{ id: dog.id, label: "Dog" }],
    }, [dog, otherDog]);
    const firstText = editor.firstChild!;
    const range = document.createRange();
    range.setStart(firstText, 0);
    range.collapse(true);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Add a reference']")?.click();
    });
    await act(async () => {
      const options = [...container.querySelectorAll<HTMLButtonElement>("[role='option']")];
      options[1]?.click();
    });

    const value = readValue(container);
    expect(value.referenceAttachments).toEqual([
      { id: otherDog.id, label: "Dog" },
      { id: dog.id, label: "Dog" },
    ]);
    expect([...container.querySelectorAll<HTMLElement>(".prompt-reference-pill")]
      .map((pill) => pill.dataset.referenceId)).toEqual([otherDog.id, dog.id]);
  });

  it("adds a separating space before the toolbar @ and retains listbox focus semantics", async () => {
    const editor = await render({ text: "Look", referenceIds: [] });
    editor.focus();
    placeCaret(editor, 1);
    // Place the caret at the end of the only text node rather than at the DOM child boundary.
    const range = document.createRange();
    range.setStart(editor.firstChild!, editor.firstChild?.nodeValue?.length ?? 0);
    range.collapse(true);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Add a reference']")?.click();
    });

    expect(readValue(container)).toEqual({ text: "Look @", referenceIds: [] });
    expect(editor.getAttribute("aria-expanded")).toBe("true");
    const listbox = container.querySelector<HTMLElement>("[role='listbox']")!;
    expect(editor.getAttribute("aria-controls")).toBe(listbox.id);
    expect(editor.getAttribute("aria-activedescendant")).toBe(
      container.querySelector<HTMLElement>("[role='option']")?.id,
    );

    const text = editor.firstChild!;
    await act(async () => {
      text.nodeValue = "Look @D";
      const typedRange = document.createRange();
      typedRange.setStart(text, text.nodeValue.length);
      typedRange.collapse(true);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(typedRange);
      editor.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: "D",
      }));
    });
    expect(container.querySelector("[role='listbox']")).not.toBeNull();
    expect(container.querySelector("[role='option']")?.textContent).toContain("Dog");
  });

  it("does not treat Enter on a pill remove button as an editor newline", async () => {
    await render({
      text: "Meet @Dog now",
      referenceIds: [dog.id],
      referenceAttachments: [{ id: dog.id, label: "Dog" }],
    });
    const remove = container.querySelector<HTMLButtonElement>("[data-remove-reference]")!;

    await act(async () => {
      remove.focus();
      remove.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }));
    });
    expect(readValue(container).text).toBe("Meet @Dog now");

    await act(async () => remove.click());
    expect(readValue(container)).toEqual({ text: "Meet now", referenceIds: [] });
  });

  it("does not duplicate native input and fully syncs an external undo", async () => {
    const editor = await render({ text: "", referenceIds: [] });
    const sentence = "אנחנו יוצאים עכשיו.";

    await act(async () => {
      editor.textContent = sentence;
      editor.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: sentence,
      }));
    });

    expect(editor.textContent).toBe(sentence);
    expect(readValue(container)).toEqual({ text: sentence, referenceIds: [] });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-testid='external-reset']")?.click();
    });

    expect(editor.textContent).toBe("");
    expect(editor.childNodes).toHaveLength(0);
    expect(readValue(container)).toEqual({ text: "", referenceIds: [] });
  });
});
