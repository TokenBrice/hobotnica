import { expect, it } from "vite-plus/test";
import { countThreadSearchOccurrences, firstThreadSearchOffset } from "./threadSearch.ts";

it("counts non-overlapping occurrences without invalidating Unicode offsets", () => {
  expect(countThreadSearchOccurrences("Deploy the Deployment", "deploy")).toBe(2);
  expect(firstThreadSearchOffset("Deploy the Deployment", "deploy")).toBe(0);
  expect(countThreadSearchOccurrences("aaaa", "aa")).toBe(2);
  expect(firstThreadSearchOffset("İİİ needle", "needle")).toBe(4);
});

it("matches both Greek sigma forms without changing source offsets", () => {
  expect(countThreadSearchOccurrences("ΟΣ ος οσ", "Σ")).toBe(3);
  expect(countThreadSearchOccurrences("ΟΣ ος οσ", "ς")).toBe(3);
  expect(firstThreadSearchOffset("İ ΟΣ", "Σ")).toBe(3);
});

it("matches straight and curly apostrophes without changing source offsets", () => {
  expect(countThreadSearchOccurrences("don't don’t", "don’t")).toBe(2);
  expect(firstThreadSearchOffset("İ don‘t", "don't")).toBe(2);
});

it("matches dotted capital I without changing source offsets", () => {
  expect(firstThreadSearchOffset("📍 İstanbul ıstanbul i\u0307stanbul", "istanbul")).toBe(3);
  expect(countThreadSearchOccurrences("📍 İstanbul ıstanbul i\u0307stanbul", "istanbul")).toBe(1);
  expect(countThreadSearchOccurrences("Istanbul istanbul", "İSTANBUL")).toBe(2);
});
