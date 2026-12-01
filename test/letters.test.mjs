import assert from "node:assert/strict";
import { normalizeLetters } from "../src/shared/util.js";

assert.deepEqual(normalizeLetters("ABC"), ["A", "B", "C"]);
assert.deepEqual(normalizeLetters("A、C、G"), ["A", "C", "G"]);
assert.deepEqual(normalizeLetters("ＡＣＧ"), ["A", "C", "G"]);
assert.deepEqual(normalizeLetters("order: B,A,D"), ["B", "A", "D"]);
assert.deepEqual(normalizeLetters(""), []);
assert.deepEqual(normalizeLetters(null), []);

console.log("letters: all assertions passed");
