import { describe, expect, it } from "vitest";
import { privateDir } from "../scripts/lib/private-dir.ts";

describe("privateDir", () => {
  it("uses ~/.config/outside-view by default", () => {
    expect(privateDir({}, "/home/someone")).toBe("/home/someone/.config/outside-view");
  });

  it("follows XDG_CONFIG_HOME when it is set", () => {
    expect(privateDir({ XDG_CONFIG_HOME: "/elsewhere/config/" }, "/home/someone")).toBe(
      "/elsewhere/config/outside-view",
    );
  });

  it("ignores an empty XDG_CONFIG_HOME", () => {
    expect(privateDir({ XDG_CONFIG_HOME: "  " }, "/home/someone/")).toBe(
      "/home/someone/.config/outside-view",
    );
  });
});
