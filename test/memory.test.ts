import { expect, it } from "vitest";
import { grounded, proposals } from "../src/memory";

it("grounds a Because only in the owner's words and the agent's own verdicts and lessons", () => {
  const words = ["Find Go roles.\nFor the analyst: favour  remote teams.", "Builds agents on Workers."];
  const ids = new Set(["v12.1", "l3"]);
  expect(grounded('You asked to "favour remote teams..."', words, ids)).toBe(true);
  expect(grounded("“builds agents on workers” and v12.1, l3", words, ids)).toBe(true);
  expect(grounded('"favour onsite teams"', words, ids)).toBe(false); // not what the owner said
  expect(grounded('"favour remote teams" and v99.1', words, ids)).toBe(false); // one bad citation sinks it
  expect(grounded("it looks promising", words, ids)).toBe(false); // names no basis
});

it("keeps proposed lessons only when they cite verdicts shown this run and are new", () => {
  const shown = new Set(["v12.1", "v12.2"]);
  const text = [
    "- preferences: Skip paid-only tools. [v12.1]",
    "- Lessons: Propose a trial, not a purchase. [v12.1, v12.2]",
    "- lessons: From the page itself. [v40.1]",
    "- lessons: No citation at all.",
    "- about: Wrong area. [v12.1]",
    "- preferences: Remote only. [v12.2]",
    "- preferences: One more. [v12.2]",
    "- preferences: And another. [v12.2]",
  ].join("\n");
  const { kept, dropped } = proposals(text, shown, ["remote  only."]);
  expect(kept).toEqual([
    { area: "preferences", text: "Skip paid-only tools.", source: "v12.1" },
    { area: "lessons", text: "Propose a trial, not a purchase.", source: "v12.1 v12.2" },
    { area: "preferences", text: "One more.", source: "v12.2" },
  ]);
  expect(dropped).toBe(5);
});
