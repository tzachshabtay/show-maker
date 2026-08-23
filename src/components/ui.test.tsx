import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TextInput } from "./ui";

describe("TextInput direction", () => {
  it("automatically follows the direction of authored text", () => {
    expect(renderToStaticMarkup(<TextInput aria-label="Name" />)).toContain('dir="auto"');
  });

  it("allows a caller to opt into a fixed direction", () => {
    expect(renderToStaticMarkup(<TextInput aria-label="Name" dir="ltr" />)).toContain(
      'dir="ltr"',
    );
  });
});
