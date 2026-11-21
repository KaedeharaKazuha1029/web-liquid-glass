import test from "node:test";
import assert from "node:assert/strict";
import { coversBackground, cropFromCache } from "../src/scene-capture.js";

function fill(y, height, color = "rgb(20, 30, 40)") {
  return { kind: "fill", x: 0, y, width: 360, height, color, radius: 0, alpha: 1 };
}

const image = { kind: "image", x: 0, y: -20, url: "a.jpg", source: {}, width: 360, height: 200 };
const label = { kind: "text", x: 20, y: 40, text: "Glass", color: "#fff", font: "16px sans-serif" };
const cache = { padding: 50, height: 180, paints: [image, label] };
const scroll = (delta) => cache.paints.map((p) => ({ ...p, y: p.y - delta }));

test("a common scroll offset maps to intrinsic texels, including its fractional part", () => {
  assert.equal(cropFromCache(cache, scroll(12), 1, 80), 62);
  assert.equal(cropFromCache(cache, scroll(-9), 1.5, 80), 36.5);
  assert.equal(cropFromCache(cache, scroll(50), 1, 80), 100);
  assert.equal(cropFromCache(cache, scroll(51), 1, 80), null);
  assert.equal(cropFromCache(cache, scroll(-51), 1, 80), null);
});

test("reusing a crop requires identical paints, stacking order and relative positions", () => {
  const [photo, text] = scroll(5);
  for (const paints of [
    [photo], [text, photo], [photo, { ...text, y: 40 }],
    [photo, { ...text, x: 21 }], [photo, { ...text, color: "#777" }],
    [photo, { ...text, text: "Other" }], [{ ...photo, source: {} }, text],
    [{ ...photo, url: "b.jpg" }, text],
  ]) {
    assert.equal(cropFromCache(cache, paints, 1, 80), null);
  }
});

test("a viewport-relative background can scroll only behind fully opaque coverage", () => {
  assert.ok(coversBackground([fill(0, 80)], 360, 80, 1));
  assert.ok(coversBackground([fill(40, 40), fill(0, 40)], 360, 80, 1));
  assert.ok(coversBackground([fill(20, 70), fill(-5, 35)], 360, 80, 1.5));
  for (const paints of [
    [fill(0, 40.5), fill(40.5, 39.5)], [fill(0, 39), fill(40, 40)],
    [{ ...fill(0, 80), radius: 4 }], [{ ...fill(0, 80), alpha: 0.8 }],
    [fill(0, 80, "rgba(20, 30, 40, 0.5)")], [{ ...fill(0, 80), width: 359 }],
  ]) {
    assert.equal(coversBackground(paints, 360, 80, 1), false);
  }
});
