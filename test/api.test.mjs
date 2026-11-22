import test from "node:test";
import assert from "node:assert/strict";
import {
  LiquidGlassNavigation,
  liquidGlass,
  mountLiquidGlassNavigation,
} from "../src/index.js";

test("package exports both the full class and one-line mounting API", () => {
  assert.equal(typeof LiquidGlassNavigation, "function");
  assert.equal(typeof mountLiquidGlassNavigation, "function");
  assert.equal(liquidGlass, mountLiquidGlassNavigation);
});

test("a failed second half-float target releases its partner and reports the byte fallback", () => {
  const released = [];
  const formats = [];
  const navigation = Object.assign(Object.create(LiquidGlassNavigation.prototype), {
    gl: {
      RGBA8: 0x8058, UNSIGNED_BYTE: 0x1401, bindFramebuffer() {},
      deleteTexture(texture) { released.push(texture); },
      deleteFramebuffer(framebuffer) { released.push(framebuffer); },
    },
    canvas: { dataset: { targetPrecision: "rgba16f" } },
    targets: [], targetFormat: 0x881a, targetType: 0x140b,
    createTarget() {
      formats.push(this.targetFormat);
      if (formats.length === 2) throw new Error("Incomplete float framebuffer");
      return { texture: `texture-${formats.length}`, framebuffer: `framebuffer-${formats.length}` };
    },
    resetAccumulation() {},
  });
  navigation.allocateTargets(320, 81);
  assert.deepEqual(formats, [0x881a, 0x881a, 0x8058, 0x8058]);
  assert.deepEqual(released, ["texture-1", "framebuffer-1"]);
  assert.equal(navigation.targets.length, 2);
  assert.equal(navigation.canvas.dataset.targetPrecision, "rgba8");
});
