import { describe, expect, it } from "vitest";
import {
  collectVariableSlots,
  isValidHttpUrl,
} from "./template-picker";
import type { MessageTemplate } from "@/types";

function mockTemplate(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: "tpl-1",
    user_id: "user-1",
    name: "test_template",
    language: "en_US",
    category: "Marketing",
    status: "APPROVED",
    body_text: "Hello world",
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("TemplatePicker — collectVariableSlots", () => {
  it("detects media header types (image, video, document)", () => {
    const imgTpl = mockTemplate({ header_type: "image" });
    expect(collectVariableSlots(imgTpl).mediaHeaderType).toBe("image");

    const vidTpl = mockTemplate({ header_type: "video" });
    expect(collectVariableSlots(vidTpl).mediaHeaderType).toBe("video");

    const docTpl = mockTemplate({ header_type: "document" });
    expect(collectVariableSlots(docTpl).mediaHeaderType).toBe("document");
  });

  it("returns null mediaHeaderType for text or missing header", () => {
    const textTpl = mockTemplate({
      header_type: "text",
      header_content: "Welcome {{1}}",
    });
    const slots = collectVariableSlots(textTpl);
    expect(slots.mediaHeaderType).toBeNull();
    expect(slots.headerVarCount).toBe(1);

    const noneTpl = mockTemplate();
    expect(collectVariableSlots(noneTpl).mediaHeaderType).toBeNull();
  });

  it("collects body variables and url button slots alongside media headers", () => {
    const tpl = mockTemplate({
      header_type: "image",
      body_text: "Hi {{1}}, your order {{2}} is ready.",
      buttons: [
        { type: "URL", text: "Track", url: "https://example.com/track/{{1}}" },
        { type: "QUICK_REPLY", text: "Thanks" },
      ],
    });

    const slots = collectVariableSlots(tpl);
    expect(slots.mediaHeaderType).toBe("image");
    expect(slots.bodyVars).toEqual([1, 2]);
    expect(slots.urlButtonSlots).toHaveLength(1);
    expect(slots.urlButtonSlots[0]).toMatchObject({
      index: 0,
      text: "Track",
      url: "https://example.com/track/{{1}}",
    });
  });
});

describe("TemplatePicker — isValidHttpUrl", () => {
  it("validates http and https URLs", () => {
    expect(isValidHttpUrl("https://example.com/img.jpg")).toBe(true);
    expect(isValidHttpUrl("http://example.com/img.png")).toBe(true);
    expect(isValidHttpUrl("not-a-url")).toBe(false);
    expect(isValidHttpUrl("ftp://example.com/img.jpg")).toBe(false);
    expect(isValidHttpUrl("")).toBe(false);
  });
});
