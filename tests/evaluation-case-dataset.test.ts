import { afterEach, beforeEach, expect, test } from "bun:test";
import { datasetToOffer, rememberDataset } from "../app/src/components/evaluations/case-save";

const dataset = (id: string, name: string) => ({ id, name });
const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => {
  const saved = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) } });
});
afterEach(() => { if (previous) Object.defineProperty(globalThis, "localStorage", previous); else Reflect.deleteProperty(globalThis, "localStorage"); });

test("the dataset of another agent is not filled in", () => {
  const review = dataset("2", "code_review_agent cases"), refunds = dataset("1", "Refunds");
  rememberDataset("code_review_agent", "2");
  expect(datasetToOffer("support-agent", [review])).toBeUndefined();
  expect(datasetToOffer("support-agent", [review, refunds])).toBe("1");
  expect(datasetToOffer("code_review_agent", [refunds, review])).toBe("2");
});

test("a dataset that no agent used yet is filled in, the newest first", () => {
  expect(datasetToOffer("support-agent", [dataset("2", "Release checks"), dataset("1", "Refunds")])).toBe("2");
  expect(datasetToOffer("support-agent", [])).toBeUndefined();
});

test("the dataset named after the agent comes before a newer one", () => {
  expect(datasetToOffer("support-agent", [dataset("2", "Refunds"), dataset("1", "support-agent cases")])).toBe("1");
  expect(datasetToOffer("Support agent", [dataset("2", "Refunds"), dataset("1", "support agent")])).toBe("1");
});

test("the dataset used last for the agent comes first, until it is deleted", () => {
  const datasets = [dataset("2", "support-agent cases"), dataset("1", "Refunds")];
  rememberDataset("support-agent", "1");
  expect(datasetToOffer("support-agent", datasets)).toBe("1");
  expect(datasetToOffer("support-agent", datasets.slice(0, 1))).toBe("2");
});

test("a dataset that two agents share stays filled in for both", () => {
  rememberDataset("support-agent", "1");
  rememberDataset("billing-agent", "1");
  expect(datasetToOffer("support-agent", [dataset("1", "Shared")])).toBe("1");
  expect(datasetToOffer("billing-agent", [dataset("1", "Shared")])).toBe("1");
});

test("a case without a run starts in the newest dataset", () => {
  rememberDataset("support-agent", "2");
  expect(datasetToOffer("", [dataset("2", "Refunds"), dataset("1", "Parcels")])).toBe("2");
});
