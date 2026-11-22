import test from "node:test";
import assert from "node:assert/strict";
import { LiquidGlassNavigation } from "../src/liquid-glass-navigation.js";

const luminance = "--liquid-glass-label-luminance";

function makeLabel(left, top) {
  const rect = { left, top, width: 20, height: 9 };
  const properties = new Map();
  return {
    rect,
    getBoundingClientRect: () => rect,
    dataset: {},
    style: {
      getPropertyValue: (name) => properties.get(name) ?? "",
      setProperty: (name, value) => properties.set(name, value),
    },
  };
}

function fixture() {
  const labels = [makeLabel(16, 12), makeLabel(85, 45)];
  const viewport = { left: 12, top: 10, width: 80, height: 40 };
  const surfaces = [0, 1].map((index) => ({
    index, sceneCanvas: { width: 120, height: 80, leftWhites: index ? 0 : 5, rightWhites: 1 },
  }));
  const sources = surfaces.map(() => ({ scene: { width: 120, height: 80 } }));
  const shot = { surface: surfaces[0], sourceTop: 8, upload: false };
  const draws = [], reads = [], rows = [];
  const nav = Object.assign(Object.create(LiquidGlassNavigation.prototype), {
    canvas: { width: 120, height: 60, getBoundingClientRect: () => viewport },
    navElement: { querySelectorAll: () => labels },
    options: { autoLabelContrast: true },
    pixelRatio: 1.5, sources, source: sources[0], sourceTop: shot.sourceTop,
    capture: { capture: () => shot, dispose() {} },
    gl: { pixelStorei() {}, bindTexture() {}, texSubImage2D() {} },
    readabilityCanvas: { height: 3 },
    readabilityContext: {
      clearRect() { rows.length = 0; },
      drawImage(image, ...rects) {
        draws.push([image, ...rects]);
        rows.push(rects[0] < 60 ? image.leftWhites : image.rightWhites);
      },
      getImageData(...rect) {
        reads.push(rect);
        const data = new Uint8ClampedArray(rect[2] * rect[3] * 4);
        rows.forEach((whites, i) => data.fill(255, i * 21 * 4, (i * 21 + whites) * 4));
        return { data };
      },
    },
    resetAccumulation() {},
  });
  function capture(expectedDraws) {
    const drawCount = draws.length;
    const readCount = reads.length;
    assert.equal(nav.captureSceneNow(true, true), true);
    assert.equal(draws.length - drawCount, expectedDraws);
    assert.equal(reads.length - readCount, expectedDraws > 0 ? 1 : 0);
  }
  return { nav, labels, shot, surfaces, draws, reads, capture };
}

function output(label) {
  return [label.dataset.liquidGlassTone, label.style.getPropertyValue(luminance)];
}

test("an unchanged crop reads the 7×3 samples once and restores externally edited labels", () => {
  const { labels, shot, draws, reads, capture } = fixture();
  const [first, second] = labels;
  capture(2); // A crop hit still needs pixels when there is no previous result.
  assert.deepEqual(draws, [
    [shot.surface.sceneCanvas, 6, 11, 30, 13.5, 0, 0, 7, 3],
    [shot.surface.sceneCanvas, 109.5, 60.5, 10.5, 7.5, 0, 3, 7, 3],
  ]);
  assert.deepEqual(reads, [[0, 0, 7, 6]]);
  assert.deepEqual(output(first), ["dark", "0.2381"]);
  assert.deepEqual(output(second), ["light", "0.0476"]);
  capture(0);
  delete first.dataset.liquidGlassTone;
  second.style.setProperty(luminance, "0.8888");
  capture(0);
  assert.deepEqual(output(first), ["dark", "0.2381"]);
  assert.deepEqual(output(second), ["light", "0.0476"]);
});

test("moving, replacing, reordering, and hiding labels updates the sampled rectangles", () => {
  const { labels, capture } = fixture();
  capture(2);
  labels[0].rect.left = 60;
  capture(2);
  assert.deepEqual(output(labels[0]), ["light", "0.0476"]);
  labels[0].rect.top += 0.1;
  capture(2);
  labels[0].rect.width -= 0.1;
  capture(2);
  labels[0].rect.height -= 0.1;
  capture(2);
  labels.reverse();
  capture(2);
  labels[0] = makeLabel(85, 45);
  capture(2);
  assert.deepEqual(output(labels[0]), ["light", "0.0476"]);
  labels.pop();
  capture(1);
  labels[0].rect.width = 0;
  labels[0].style.setProperty(luminance, "hidden");
  capture(0);
  assert.equal(labels[0].style.getPropertyValue(luminance), "hidden");
  labels[0].rect.width = 20;
  capture(1);
  labels.push(makeLabel(16, 12));
  capture(2);
  assert.deepEqual(output(labels[1]), ["dark", "0.2381"]);
  capture(0);
});

test("rasterizing or switching crops and surfaces always reads the current pixels", () => {
  const { nav, surfaces, shot, labels, capture } = fixture();
  capture(2);
  surfaces[0].sceneCanvas.leftWhites = 21;
  shot.upload = true;
  capture(2);
  assert.deepEqual(output(labels[0]), ["dark", "1.0000"]);
  shot.upload = false;
  capture(0);
  shot.sourceTop++;
  capture(2);
  shot.sourceTop--;
  capture(2);
  shot.surface = surfaces[1];
  capture(2);
  assert.deepEqual(output(labels[0]), ["light", "0.0000"]);
  shot.surface = surfaces[0];
  capture(2);
  nav.options.autoLabelContrast = false;
  shot.upload = true;
  surfaces[0].sceneCanvas.leftWhites = 1;
  capture(0);
  nav.options.autoLabelContrast = true;
  shot.upload = false;
  capture(2);
  assert.deepEqual(output(labels[0]), ["light", "0.0476"]);
});

test("disposing releases the last label references", (t) => {
  const { nav, capture } = fixture();
  capture(2);
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => { delete globalThis.cancelAnimationFrame; });
  nav.gl = null;
  nav.detachEvents = () => {};
  nav.dispose();
  assert.equal(nav.lastContrastSamples, null);
});
