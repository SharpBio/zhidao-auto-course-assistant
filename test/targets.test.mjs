import assert from "node:assert/strict";
import {
  DEFAULT_TARGETS,
  normalizePattern,
  normalizeTargets,
  originPatternOf,
  patternFromUrl,
  matchTarget,
  schemeVariants,
} from "../src/shared/targets.js";

const eq = (actual, expected, label) =>
  assert.equal(actual, expected, `${label}: ${actual} !== ${expected}`);

eq(normalizePattern("https://example.com"), "https://example.com/*", "bare path");
eq(normalizePattern("example.com"), "*://example.com/*", "no scheme");
eq(normalizePattern("http://192.168.1.5:8080/*"), "http://192.168.1.5/*", "port");
eq(
  normalizePattern("https://example.com:443/course/*"),
  "https://example.com/course/*",
  "port + path"
);
eq(
  normalizePattern("https://example.com/course?x=1"),
  "https://example.com/course",
  "query stripped"
);
eq(
  normalizePattern("https://example.com?x=1"),
  "https://example.com/*",
  "query without path"
);
eq(
  normalizePattern("https://example.com/#/route"),
  "https://example.com/*",
  "hash route"
);
eq(normalizePattern("localhost:8000"), "*://localhost/*", "bare host port");
eq(normalizePattern("https://*.example.com/*"), "https://*.example.com/*", "wild host");
eq(normalizePattern("*://*/*"), "*://*/*", "all");
eq(normalizePattern("ftp://example.com/*"), null, "bad scheme");
eq(normalizePattern("https://"), null, "no host");
eq(normalizePattern("https://example.com:abc/*"), null, "bad port");
eq(normalizePattern("https://example.com./*"), null, "trailing dot");

eq(
  JSON.stringify(normalizeTargets(["example.com", "example.com", "https://example.com/*"])),
  JSON.stringify(["*://example.com/*", "https://example.com/*"]),
  "dedupe"
);
eq(
  JSON.stringify(schemeVariants("example.com")),
  JSON.stringify(["http://example.com/*", "https://example.com/*"]),
  "scheme variants"
);
eq(
  JSON.stringify(schemeVariants("https://example.com/course/*")),
  JSON.stringify(["https://example.com/course/*"]),
  "scheme variant single"
);
eq(schemeVariants("ftp://example.com/*").length, 0, "scheme variant invalid");

eq(
  originPatternOf("https://example.com/course/*"),
  "https://example.com/*",
  "origin pattern"
);
eq(
  originPatternOf("https://example.com:8443/course/*"),
  "https://example.com/*",
  "origin pattern port"
);
eq(patternFromUrl("http://localhost:8000/mock"), "http://localhost/*", "url pattern");
eq(
  patternFromUrl("https://user:pass@example.com/x?y=1"),
  "https://example.com/*",
  "url credentials"
);
eq(patternFromUrl("chrome://extensions"), null, "chrome url");

assert.equal(matchTarget("https://a.example.com/x", ["*://*.example.com/*"]), true);
assert.equal(matchTarget("https://example.com/", ["*://*.example.com/*"]), true);
assert.equal(matchTarget("https://badexample.com/", ["*://*.example.com/*"]), false);
assert.equal(
  matchTarget("https://studyvideoh5.zhihuishu.com/course/1", DEFAULT_TARGETS),
  true
);
assert.equal(
  matchTarget("https://onlineexamh5new.zhihuishu.com/stuExamWeb.html#/webExamList?recruitId=x", DEFAULT_TARGETS),
  true
);
assert.equal(matchTarget("https://other.zhihuishu.com/x", DEFAULT_TARGETS), false);
assert.equal(matchTarget("http://localhost:8000/x", DEFAULT_TARGETS), false);
assert.equal(matchTarget("https://example.com/course/1", ["https://example.com/course/*"]), true);
assert.equal(matchTarget("https://example.com/other", ["https://example.com/course/*"]), false);
assert.equal(matchTarget("http://example.com/x", ["https://example.com/*"]), false);
assert.equal(matchTarget("https://example.com/foobar", ["https://example.com/foo*"]), true);
assert.equal(matchTarget("chrome://extensions", ["*://*/*"]), false);

console.log("targets: all assertions passed");
