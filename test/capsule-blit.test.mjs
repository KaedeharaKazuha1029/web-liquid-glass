import test from "node:test";
import assert from "node:assert/strict";
import { LiquidGlassNavigation } from "../src/liquid-glass-navigation.js";

test("capsule draws blit only when the new scissor leaves prior writes uncovered", (t) => {
  class Canvas {
    width = 100;
    height = 40;
    dataset = {};
    classList = { add() {}, remove() {} };
    getContext() { return {}; }
    getBoundingClientRect() { return { left: 0, top: 0 }; }
  }
  globalThis.HTMLCanvasElement = Canvas;
  globalThis.document = { createElement: () => new Canvas(), createRange: () => ({}) };
  t.after(() => {
    delete globalThis.HTMLCanvasElement;
    delete globalThis.document;
  });

  class TestNavigation extends LiquidGlassNavigation {
    initializeWebGL() {}
    applyUniforms() {}
    scheduleDraw() {}
  }
  const canvas = new Canvas();
  const bounds = { left: 0, top: 10, width: 100, height: 20 };
  const nav = new TestNavigation({
    canvas, sceneRoot: canvas,
    navElement: { classList: canvas.classList, getBoundingClientRect: () => bounds },
    maxAccumulation: 1, capsuleMaxAccumulation: 2, capsuleWidthRatio: 0.2, capsuleHeightScale: 1,
    mobilePerformance: false,
  });
  const calls = [];
  nav.gl = {
    READ_FRAMEBUFFER: 0x8ca8, COLOR_BUFFER_BIT: 0x4000, NEAREST: 0x2600,
    bindFramebuffer(target, framebuffer) {
      if (target === this.READ_FRAMEBUFFER) calls.push(["read", framebuffer]);
    },
    blitFramebuffer(...args) { calls.push(["blit", ...args]); },
    scissor(...args) { calls.push(["scissor", ...args]); },
    drawArrays() { calls.push("draw"); },
    disable() {}, viewport() {}, bindVertexArray() {}, enable() {},
    useProgram() {}, activeTexture() {}, bindTexture() {}, uniform1i() {},
  };
  nav.running = true;
  nav.targets = [{ framebuffer: "A" }, { framebuffer: "B" }];

  function draw(scissor, copiedBounds) {
    const expected = [];
    if (copiedBounds) {
      expected.push(["read", nav.targets[nav.readTarget].framebuffer]);
      expected.push(["blit", ...copiedBounds, ...copiedBounds, nav.gl.COLOR_BUFFER_BIT, nav.gl.NEAREST]);
    }
    if (scissor) expected.push(["scissor", ...scissor]);
    nav.drawFrame(0);
    assert.deepEqual(calls.splice(0), [...expected, "draw", "draw"]);
  }

  draw();
  nav.setPointer(0.2);
  draw([8, 8, 24, 24], [0, 0, 100, 40]); // First partial pass after a full trace.
  draw([8, 8, 24, 24]); // Stationary accumulation.
  nav.setPointer(0.4);
  draw([8, 8, 44, 24]); // The expanded scissor includes the old capsule.
  nav.setPointer(0.6);
  draw([28, 8, 44, 24], [8, 8, 52, 32]); // Partial overlap.
  nav.hideCapsule();
  draw([48, 8, 24, 24], [28, 8, 72, 32]); // The hide pass shrinks the rectangle.
  draw([48, 8, 24, 24]);
  nav.setPointer(0.9);
  draw([78, 8, 22, 24], [48, 8, 72, 32]); // Disjoint from the hidden capsule.
  nav.setPointer(0.5);
  draw([38, 8, 62, 24]);
  nav.setPointer(0.4);
  draw([28, 8, 34, 24], [38, 8, 100, 32]); // Prior writes extend past the right edge.

  bounds.top = 0;
  nav.setPointer(0.4, 0);
  draw([28, 8, 24, 32], [28, 8, 62, 32]);
  bounds.top = -6;
  nav.setPointer(0.4, 1);
  draw([28, 18, 24, 22], [28, 8, 52, 40]); // Bottom edge.
  bounds.top = 24;
  nav.setPointer(0.4, 0);
  draw([28, 0, 24, 40]);
  bounds.top = 25;
  nav.setPointer(0.4, 1);
  draw([28, 0, 24, 18], [28, 0, 52, 40]); // Top edge.

  bounds.top = 10;
  nav.setCapsuleGeometry({ widthRatio: 1, heightScale: 2 });
  nav.setPointer(0.5);
  draw();
  nav.setPointer(0.5, 0);
  draw([0, 0, 100, 40]); // The scissor covers even a previous full trace.
});
