import {
  DEFAULT_MATERIAL,
  DEFAULT_OPTIONS,
  clamp,
  chooseReadableTextTone,
  computeCapsuleRect,
  rectRelativeToViewport,
  relativeLuminance,
  resolvePerformanceOptions,
} from "./layout.js";
import { DomSceneCapture } from "./scene-capture.js";
import {
  createTraceFragmentShader,
  displayFragmentShaderSource,
  vertexShaderSource,
} from "./shaders.js";

function mergeOptions(options) {
  const performance = resolvePerformanceOptions(options);
  return {
    ...DEFAULT_OPTIONS,
    ...options,
    ...performance,
    material: {
      ...DEFAULT_MATERIAL,
      ...(options.material || {}),
    },
  };
}

function createShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader) || "Shader compilation failed.";
    gl.deleteShader(shader);
    throw new Error(message);
  }
  return shader;
}

function createProgram(gl, vertexSource, fragmentSource) {
  const vertex = createShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = createShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program) || "Program linking failed.";
    gl.deleteProgram(program);
    throw new Error(message);
  }
  return program;
}

function createSourceTexture(gl, pixel = [17, 17, 23, 255]) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array(pixel),
  );
  return { texture, width: 1, height: 1 };
}

function createSourcePair(gl) {
  return { scene: createSourceTexture(gl), mask: createSourceTexture(gl, [0, 0, 0, 255]) };
}

function uploadSourceTexture(gl, target, image) {
  gl.bindTexture(gl.TEXTURE_2D, target.texture);
  if (image.width === target.width && image.height === target.height) {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
  } else {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    target.width = image.width;
    target.height = image.height;
  }
}

const TRACE_UNIFORM_NAMES = [
  "uScene",
  "uTextMask",
  "uHasTextMask",
  "uPrevious",
  "uResolution",
  "uSceneWindow",
  "uNavRect",
  "uCapsuleRect",
  "uPreviousCapsuleRect",
  "uCapsuleVisible",
  "uCapsuleOnly",
  "uFrame",
  "uFrameCount",
  "uByteHistory",
  "uReset",
  "uMouse",
  "uReverseDisplacement",
  "uEdgeCurvature",
  "uOpticalThickness",
  "uEdgeBandRatio",
  "uRefractionVisibleRatio",
  "uBlendFeather",
  "uFrostedStrength",
  "uFrostedAttenuation",
  "uBlurSpacing",
  "uDispersionStrength",
  "uHighlightStrength",
  "uTintColor",
  "uTintMix",
];

const HIDDEN_CAPSULE_RECT = Object.freeze([-10000, -10000, 1, 1]);

function capsuleTraceBounds(rect, previous, width, height) {
  const [x, y, w, h] = rect;
  const [previousX, previousY, previousW, previousH] = previous;
  // Include the shader's antialiased edge, then convert to GL's bottom-left origin.
  const left = clamp(Math.floor(Math.min(x, previousX) - 2), 0, width);
  const right = clamp(Math.ceil(Math.max(x + w, previousX + previousW) + 2), 0, width);
  const top = clamp(Math.floor(Math.min(y, previousY) - 2), 0, height);
  const bottom = clamp(Math.ceil(Math.max(y + h, previousY + previousH) + 2), 0, height);
  return [left, height - bottom, right, height - top];
}

/**
 * Reusable WebGL2 liquid-glass navigation renderer.
 *
 * The component renders only the optical layer. DOM buttons remain responsible
 * for semantics and pointer interaction and stay out of uScene, preventing a
 * second refracted copy of navigation labels.
 */
export class LiquidGlassNavigation {
  constructor(options) {
    if (!options?.navElement || !options?.canvas) {
      throw new TypeError("navElement and canvas are required.");
    }
    if (!(options.canvas instanceof HTMLCanvasElement)) {
      throw new TypeError("canvas must be an HTMLCanvasElement.");
    }

    this.options = mergeOptions(options);
    this.navElement = options.navElement;
    this.pointerElement = options.pointerElement || options.navElement;
    this.canvas = options.canvas;
    this.sceneRoot = options.sceneRoot || document.body;
    this.canvas.dataset.liquidGlassCanvas = "";
    this.canvas.classList.add("liquid-glass-canvas");
    this.navElement.classList.add("liquid-glass-nav");

    this.gl = null;
    this.supported = false;
    this.running = false;
    this.disposed = false;
    this.pixelRatio = 1;
    this.readTarget = 0;
    this.targets = [];
    this.accumulatedFrames = 0;
    this.pointerX = 0.5;
    this.pointerY = 0.5;
    this.capsuleVisible = false;
    this.navRect = [0, 0, 1, 1];
    this.capsuleRect = [0, 0, 1, 1];
    this.previousCapsuleRect = null;
    this.renderedCapsuleRect = null;
    this.capsuleAccumulatedFrames = 0;
    this.capsuleOnlyUpdate = false;
    this.lastTraceBounds = null;
    this.animationFrame = 0;
    this.sceneDirty = false;
    this.scrollPending = false;
    this.sourceTop = 0;
    this.limitScrollCapture = this.options.mobileProfile
      ? options.mobilePerformance?.captureMinIntervalMs != null
      : options.captureMinIntervalMs != null;
    this.captureTimer = 0;
    this.lastCaptureTime = -Infinity;
    this.lastFrameMs = 0;
    this.lastDrawTime = -Infinity;
    this.lastStatsTime = 0;
    this.targetFormat = null;
    this.targetType = null;
    this.observers = [];
    this.activeTouchPointerId = null;
    this.pendingPointerPoint = null;
    this.sources = [];
    this.hasTextMask = false;
    this.lastContrastSamples = null;
    this.readabilityCanvas = document.createElement("canvas");
    this.readabilityCanvas.width = 7;
    this.readabilityCanvas.height = 3;
    this.readabilityContext = this.readabilityCanvas.getContext("2d", {
      alpha: false,
      willReadFrequently: true,
    });
    this.canvas.dataset.performanceProfile = this.options.mobileProfile ? "mobile" : "desktop";

    try {
      this.initializeWebGL();
      this.capture = new DomSceneCapture({
        sceneRoot: this.sceneRoot,
        glassCanvas: this.canvas,
        readForContrast: this.options.autoLabelContrast,
        background: this.options.captureBackground,
        allowCrossOriginImages: this.options.allowCrossOriginImages,
        ignoredElements: this.options.captureNavigationContent
          ? []
          : [this.navElement],
      });
      this.supported = true;
      this.navElement.classList.remove("liquid-glass--unsupported");
    } catch (error) {
      this.markUnsupported(error);
    }
  }

  initializeWebGL() {
    const gl = this.canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("WebGL2 is not available in this browser.");
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);

    this.traceProgram = createProgram(
      gl,
      vertexShaderSource,
      createTraceFragmentShader(
        this.options.pathsPerPixel,
        this.options.blurSampleCount,
        this.options.capsulePathsPerPixel,
        this.options.capsuleMaxAccumulation,
        this.options.mobileProfile,
      ),
    );
    this.displayProgram = createProgram(
      gl,
      vertexShaderSource,
      displayFragmentShaderSource,
    );
    this.traceUniforms = Object.fromEntries(
      TRACE_UNIFORM_NAMES.map((name) => [name, gl.getUniformLocation(this.traceProgram, name)]),
    );
    this.displayTextureUniform = gl.getUniformLocation(this.displayProgram, "uTexture");

    this.vertexArray = gl.createVertexArray();
    this.vertexBuffer = gl.createBuffer();
    gl.bindVertexArray(this.vertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.source = createSourcePair(gl);
    this.sources.push(this.source);
    const useFloatTargets = this.options.preferFloatTargets && (
      gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float")
    );
    this.targetFormat = useFloatTargets ? gl.RGBA16F : gl.RGBA8;
    this.targetType = useFloatTargets ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    this.canvas.dataset.targetPrecision = useFloatTargets ? "rgba16f" : "rgba8";
  }

  markUnsupported(error) {
    this.supported = false;
    this.navElement.classList.add("liquid-glass--unsupported");
    this.canvas.hidden = true;
    const reason = error instanceof Error ? error.message : String(error);
    this.options.onError?.(new Error(reason));
    console.warn("[web-liquid-glass] WebGL2 renderer unavailable:", reason);
  }

  isSupported() {
    return this.supported;
  }

  start() {
    if (!this.supported || this.running || this.disposed) return this.supported;
    try {
      this.running = true;
      this.attachEvents();
      this.resize();
      this.refreshScene();
      this.options.onReady?.();
      return true;
    } catch (error) {
      this.running = false;
      this.detachEvents();
      this.markUnsupported(error);
      return false;
    }
  }

  attachEvents() {
    this.pointerElement.addEventListener("pointerdown", this.handlePointerDown);
    this.pointerElement.addEventListener("pointermove", this.handlePointerMove);
    this.pointerElement.addEventListener("pointerleave", this.hideCapsule);
    window.addEventListener("pointerup", this.handlePointerEnd);
    window.addEventListener("pointercancel", this.handlePointerEnd);
    this.navElement.addEventListener("click", this.handleNavigationClick);
    window.addEventListener("scroll", this.handleScroll, { capture: true, passive: true });
    window.addEventListener("resize", this.resize, { passive: true });
    document.addEventListener("load", this.handleResourceLoad, true);

    if (this.options.observe && "ResizeObserver" in window) {
      const observer = new ResizeObserver(this.resize);
      observer.observe(this.navElement);
      observer.observe(this.canvas);
      this.observers.push(observer);
    }

    if (this.options.observe && "MutationObserver" in window) {
      const observer = new MutationObserver((mutations) => {
        const relevant = mutations.some((mutation) => {
          const element = mutation.target instanceof Element
            ? mutation.target
            : mutation.target.parentElement;
          return Boolean(
            element &&
            element !== this.canvas &&
            !this.navElement.contains(element) &&
            !element.closest("[data-liquid-glass-canvas]") &&
            (mutation.attributeName === "data-liquid-glass-ignore" ||
              !element.closest("[data-liquid-glass-ignore]")),
          );
        });
        if (relevant) this.refreshScene();
      });
      observer.observe(this.sceneRoot, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class", "hidden", "src", "srcset", "sizes", "style", "width", "height", "data-liquid-glass-ignore"],
      });
      this.observers.push(observer);
    }

    document.fonts?.addEventListener("loadingdone", this.refreshScene);
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!this.disposed) this.refreshScene();
      });
    }
  }

  detachEvents() {
    this.pointerElement.removeEventListener("pointerdown", this.handlePointerDown);
    this.pointerElement.removeEventListener("pointermove", this.handlePointerMove);
    this.pointerElement.removeEventListener("pointerleave", this.hideCapsule);
    window.removeEventListener("pointerup", this.handlePointerEnd);
    window.removeEventListener("pointercancel", this.handlePointerEnd);
    this.navElement.removeEventListener("click", this.handleNavigationClick);
    window.removeEventListener("scroll", this.handleScroll, true);
    window.removeEventListener("resize", this.resize);
    document.removeEventListener("load", this.handleResourceLoad, true);
    document.fonts?.removeEventListener("loadingdone", this.refreshScene);
    this.observers.forEach((observer) => observer.disconnect());
    this.observers.length = 0;
  }

  handlePointerDown = (event) => {
    if (
      !this.options.mobileProfile ||
      !this.options.capsuleOnTouch ||
      event.pointerType === "mouse"
    ) return;
    this.activeTouchPointerId = event.pointerId;
    // Capture on the pressed element so a tap still activates its button or link.
    event.target?.setPointerCapture?.(event.pointerId);
    this.handlePointerMove(event);
  };

  handlePointerMove = (event) => {
    if (this.options.mobileProfile && event.pointerType !== "mouse") {
      if (event.pointerId !== this.activeTouchPointerId) return;
    } else if (!this.options.capsuleOnTouch && event.pointerType !== "mouse") {
      this.hideCapsule();
      return;
    }
    this.pendingPointerPoint = { x: event.clientX, y: event.clientY };
    this.scheduleDraw();
  };

  handlePointerEnd = (event) => {
    if (event.pointerId !== this.activeTouchPointerId) return;
    this.activeTouchPointerId = null;
    this.hideCapsule();
  };

  handleNavigationClick = () => {
    window.setTimeout(this.refreshScene, 0);
  };

  handleResourceLoad = (event) => {
    if (
      event.target instanceof HTMLImageElement ||
      event.target instanceof HTMLVideoElement
    ) {
      this.refreshScene();
    }
  };

  setPointer(x, y = 0.5) {
    if (!this.supported || this.disposed) return;
    this.pendingPointerPoint = null;
    const nextX = clamp(x, 0, 1);
    const nextY = clamp(y, 0, 1);
    if (this.capsuleVisible && nextX === this.pointerX && nextY === this.pointerY) return;
    this.pointerX = nextX;
    this.pointerY = nextY;
    this.capsuleVisible = true;
    this.updateRects();
    this.resetCapsuleAccumulation();
  }

  hideCapsule = (event) => {
    if (
      this.options.mobileProfile &&
      this.options.capsuleOnTouch &&
      event?.pointerType &&
      event.pointerType !== "mouse"
    ) return;
    this.pendingPointerPoint = null;
    if (!this.capsuleVisible || this.disposed) return;
    this.capsuleVisible = false;
    this.updateRects();
    this.resetCapsuleAccumulation();
  };

  /** Update optical material uniforms without recreating the renderer. */
  setMaterial(patch = {}) {
    if (!patch || typeof patch !== "object" || this.disposed) return;
    this.options.material = {
      ...this.options.material,
      ...patch,
    };
    this.resetAccumulation();
  }

  /** Update the hover capsule geometry and redraw immediately. */
  setCapsuleGeometry({ widthRatio, heightScale } = {}) {
    if (Number.isFinite(widthRatio)) {
      this.options.capsuleWidthRatio = Math.max(0.01, widthRatio);
    }
    if (Number.isFinite(heightScale)) {
      this.options.capsuleHeightScale = Math.max(0.01, heightScale);
    }
    this.updateRects();
    this.resetAccumulation();
  }

  /** Change the internal resolution cap. This reallocates render targets. */
  setMaxDpr(value) {
    if (!Number.isFinite(value) || this.disposed) return;
    this.options.maxDpr = Math.max(0.25, value);
    this.resize();
  }

  setMaxAccumulation(value) {
    if (!Number.isFinite(value) || this.disposed) return;
    this.options.maxAccumulation = Math.max(1, Math.round(value));
    this.resetAccumulation();
  }

  /** Recompile only the trace shader; textures and capture state are preserved. */
  setPathsPerPixel(value) {
    if (!this.supported || this.disposed || !Number.isFinite(value)) return false;
    const paths = Math.max(1, Math.min(12, Math.round(value)));
    if (paths === this.options.pathsPerPixel) return true;

    const gl = this.gl;
    const nextProgram = createProgram(
      gl,
      vertexShaderSource,
      createTraceFragmentShader(
        paths,
        this.options.blurSampleCount,
        this.options.capsulePathsPerPixel,
        this.options.capsuleMaxAccumulation,
        this.options.mobileProfile,
      ),
    );
    const previousProgram = this.traceProgram;
    this.traceProgram = nextProgram;
    this.traceUniforms = Object.fromEntries(
      TRACE_UNIFORM_NAMES.map((name) => [name, gl.getUniformLocation(nextProgram, name)]),
    );
    this.options.pathsPerPixel = paths;
    gl.deleteProgram(previousProgram);
    this.resetAccumulation();
    return true;
  }

  resize = () => {
    if (!this.supported || this.disposed) return;
    const cssWidth = Math.max(1, this.canvas.clientWidth);
    const cssHeight = Math.max(1, this.canvas.clientHeight);
    const nextDpr = Math.min(window.devicePixelRatio || 1, this.options.maxDpr);
    const width = Math.max(1, Math.round(cssWidth * nextDpr));
    const height = Math.max(1, Math.round(cssHeight * nextDpr));
    const changed = (
      this.targets.length !== 2 ||
      this.canvas.width !== width ||
      this.canvas.height !== height ||
      this.pixelRatio !== nextDpr
    );

    this.pixelRatio = nextDpr;
    if (changed) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.lastContrastSamples = null;
      this.capture.resize(cssWidth, cssHeight, this.pixelRatio, this.maxTextureSize);
      if (this.sources.length > 1) {
        const spare = this.sources.pop();
        this.gl.deleteTexture(spare.scene.texture);
        this.gl.deleteTexture(spare.mask.texture);
        this.source = this.sources[0];
      }
      this.allocateTargets(width, height);
    }
    this.updateRects();
    if (changed) this.lastCaptureTime = -Infinity;
    this.refreshScene();
  };

  updateRects() {
    const canvasBounds = this.canvas.getBoundingClientRect();
    const navBounds = this.navElement.getBoundingClientRect();
    const nav = rectRelativeToViewport(navBounds, canvasBounds, this.pixelRatio);
    this.navRect = [nav.x, nav.y, nav.width, nav.height];

    const localNavLeft = navBounds.left - canvasBounds.left;
    const localNavTop = navBounds.top - canvasBounds.top;
    const capsule = computeCapsuleRect({
      navLeft: localNavLeft,
      navTop: localNavTop,
      navWidth: navBounds.width,
      navHeight: navBounds.height,
      pointerX: this.pointerX,
      widthRatio: this.options.capsuleWidthRatio,
      heightScale: this.options.capsuleHeightScale,
    });
    this.capsuleRect = [
      capsule.x * this.pixelRatio,
      capsule.y * this.pixelRatio,
      capsule.width * this.pixelRatio,
      capsule.height * this.pixelRatio,
    ];
  }

  createTarget(width, height) {
    const gl = this.gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      this.targetFormat,
      width,
      height,
      0,
      gl.RGBA,
      this.targetType,
      null,
    );
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0,
    );
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
      throw new Error("Liquid-glass framebuffer is incomplete.");
    }
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { texture, framebuffer };
  }

  allocateTargets(width, height) {
    const gl = this.gl;
    this.targets.forEach(({ texture, framebuffer }) => {
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
    });
    this.targets = [];

    const createPair = () => {
      const first = this.createTarget(width, height);
      try {
        return [first, this.createTarget(width, height)];
      } catch (error) {
        gl.deleteTexture(first.texture);
        gl.deleteFramebuffer(first.framebuffer);
        throw error;
      }
    };
    try {
      this.targets = createPair();
    } catch (error) {
      if (this.targetFormat === gl.RGBA8) throw error;
      this.targetFormat = gl.RGBA8;
      this.targetType = gl.UNSIGNED_BYTE;
      this.targets = createPair();
      this.canvas.dataset.targetPrecision = "rgba8";
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.readTarget = 0;
    this.lastTraceBounds = null;
    this.renderedCapsuleRect = null;
    this.resetAccumulation();
  }

  refreshScene = () => {
    if (!this.supported || this.disposed) return;
    this.sceneDirty = true;
    if (!this.captureTimer) this.scheduleDraw();
  };

  handleScroll = () => {
    this.scrollPending = true;
    this.scheduleDraw();
  };

  updateScene() {
    if (!this.sceneDirty && !this.scrollPending) return;
    const delay = this.options.captureMinIntervalMs - (performance.now() - this.lastCaptureTime);
    const allowRaster = delay <= 0 || (this.scrollPending && !this.limitScrollCapture);
    if (allowRaster || this.scrollPending) {
      const captured = this.captureSceneNow(!this.sceneDirty, allowRaster);
      this.scrollPending = false;
      if (captured) {
        this.sceneDirty = false;
        clearTimeout(this.captureTimer);
        this.captureTimer = 0;
        return;
      }
    }
    if (!this.captureTimer) {
      this.captureTimer = window.setTimeout(() => {
        this.captureTimer = 0;
        this.refreshScene();
      }, Math.max(0, delay));
    }
  }

  captureSceneNow(scrollOnly, allowRaster) {
    const viewport = this.canvas.getBoundingClientRect();
    const shot = this.capture.capture(viewport, this.pixelRatio, scrollOnly, allowRaster);
    if (!shot) return false;
    const { index, sceneCanvas, maskCanvas } = shot.surface;
    const source = this.sources[index] ??= createSourcePair(this.gl);
    if (!shot.upload && source === this.source && this.sourceTop === shot.sourceTop) {
      this.updateNavigationContrast(sceneCanvas, viewport, true);
      return true;
    }

    if (shot.upload) {
      const gl = this.gl;
      try {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        uploadSourceTexture(gl, source.scene, sceneCanvas);
        if (shot.hasText) uploadSourceTexture(gl, source.mask, maskCanvas);
      } catch (error) {
        this.capture.invalidate();
        this.options.onError?.(error);
        console.error("[web-liquid-glass] Scene texture upload failed.", error);
        return true;
      } finally {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      }
      this.lastCaptureTime = performance.now();
    }
    this.source = source;
    this.sourceTop = shot.sourceTop;
    this.hasTextMask = shot.hasText;
    this.updateNavigationContrast(sceneCanvas, viewport);
    this.resetAccumulation();
    return true;
  }

  updateNavigationContrast(sceneCanvas, viewport, sameCrop = false) {
    const previous = sameCrop ? this.lastContrastSamples : null;
    this.lastContrastSamples = null;
    if (!this.options.autoLabelContrast || !this.readabilityContext) return;
    let samples = [];
    for (const label of this.navElement.querySelectorAll(this.options.labelSelector)) {
      const rect = label.getBoundingClientRect();
      const x = Math.max(0, (rect.left - viewport.left) * this.pixelRatio);
      const y = Math.max(0, (rect.top - viewport.top) * this.pixelRatio);
      const w = Math.min(this.canvas.width - x, rect.width * this.pixelRatio);
      const h = Math.min(this.canvas.height - y, rect.height * this.pixelRatio);
      if (w > 0 && h > 0) samples.push({ label, x, y: this.sourceTop + y, w, h });
    }
    if (!samples.length) return;

    // Labels can move independently of an unchanged backdrop.
    if (previous?.length === samples.length && samples.every(({ label, x, y, w, h }, i) => {
      const old = previous[i];
      return old.label === label && old.x === x && old.y === y && old.w === w && old.h === h;
    })) {
      samples = previous;
    } else {
      const context = this.readabilityContext;
      const height = samples.length * 3;
      if (this.readabilityCanvas.height !== height) this.readabilityCanvas.height = height;
      context.clearRect(0, 0, 7, height);
      samples.forEach(({ x, y, w, h }, i) => {
        context.drawImage(sceneCanvas, x, y, w, h, 0, i * 3, 7, 3);
      });
      const pixels = context.getImageData(0, 0, 7, height).data;
      samples.forEach((sample, i) => {
        let luminance = 0;
        const end = (i + 1) * 21 * 4;
        for (let j = i * 21 * 4; j < end; j += 4) {
          luminance += relativeLuminance(pixels[j], pixels[j + 1], pixels[j + 2]);
        }
        luminance /= 21;
        sample.tone = chooseReadableTextTone(luminance);
        sample.luminanceValue = luminance.toFixed(4);
      });
    }
    this.lastContrastSamples = samples;
    for (const { label, tone, luminanceValue } of samples) {
      if (label.dataset.liquidGlassTone !== tone) label.dataset.liquidGlassTone = tone;
      if (label.style.getPropertyValue("--liquid-glass-label-luminance") !== luminanceValue) {
        label.style.setProperty("--liquid-glass-label-luminance", luminanceValue);
      }
    }
  }

  applyUniforms(frameCount) {
    const gl = this.gl;
    const uniforms = this.traceUniforms;
    const material = this.options.material;

    gl.useProgram(this.traceProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.source.scene.texture);
    gl.uniform1i(uniforms.uScene, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.source.mask.texture);
    gl.uniform1i(uniforms.uTextMask, 1);
    gl.uniform1i(uniforms.uHasTextMask, this.hasTextMask ? 1 : 0);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.targets[this.readTarget].texture);
    gl.uniform1i(uniforms.uPrevious, 2);

    gl.uniform2f(uniforms.uResolution, this.canvas.width, this.canvas.height);
    gl.uniform2f(uniforms.uSceneWindow, this.sourceTop, this.source.scene.height);
    gl.uniform4fv(uniforms.uNavRect, this.navRect);
    gl.uniform4fv(uniforms.uCapsuleRect, this.capsuleRect);
    gl.uniform4fv(uniforms.uPreviousCapsuleRect, this.previousCapsuleRect ?? HIDDEN_CAPSULE_RECT);
    gl.uniform1f(uniforms.uCapsuleVisible, this.capsuleVisible ? 1 : 0);
    gl.uniform1f(uniforms.uCapsuleOnly, this.capsuleOnlyUpdate ? 1 : 0);
    const activeFrame = this.capsuleOnlyUpdate
      ? this.capsuleAccumulatedFrames
      : this.accumulatedFrames;
    gl.uniform1f(uniforms.uFrame, activeFrame);
    gl.uniform1i(uniforms.uFrameCount, frameCount);
    gl.uniform1i(uniforms.uByteHistory, this.targetFormat === gl.RGBA8);
    gl.uniform1f(uniforms.uReset, activeFrame === 0 ? 1 : 0);
    gl.uniform2f(uniforms.uMouse, this.pointerX, this.pointerY);

    gl.uniform1f(uniforms.uReverseDisplacement, material.reverseDisplacement);
    gl.uniform1f(uniforms.uEdgeCurvature, material.edgeCurvature);
    gl.uniform1f(uniforms.uOpticalThickness, material.opticalThickness);
    gl.uniform1f(uniforms.uEdgeBandRatio, material.edgeBandRatio);
    gl.uniform1f(uniforms.uRefractionVisibleRatio, material.refractionVisibleRatio);
    // Match the previous web implementation exactly: these are shader-space
    // pixel constants and must not be multiplied by devicePixelRatio again.
    gl.uniform1f(uniforms.uBlendFeather, material.blendFeatherPx);
    gl.uniform1f(uniforms.uFrostedStrength, material.frostedStrength);
    gl.uniform1f(uniforms.uFrostedAttenuation, material.frostedAttenuation);
    gl.uniform1f(uniforms.uBlurSpacing, material.blurSpacingPx);
    gl.uniform1f(uniforms.uDispersionStrength, material.dispersionStrength);
    gl.uniform1f(uniforms.uHighlightStrength, material.highlightStrength);
    gl.uniform3fv(uniforms.uTintColor, material.tintColor);
    gl.uniform1f(uniforms.uTintMix, material.tintMix);
  }

  scheduleDraw() {
    if (this.running && !this.disposed && !this.animationFrame) {
      this.animationFrame = requestAnimationFrame(this.drawFrame);
    }
  }

  drawFrame = (timestamp = performance.now()) => {
    if (!this.running || this.disposed || this.targets.length !== 2) {
      this.animationFrame = 0;
      return;
    }
    this.updateScene();
    if (this.pendingPointerPoint) {
      const { x, y } = this.pendingPointerPoint;
      const bounds = this.pointerElement.getBoundingClientRect();
      this.setPointer(
        (x - bounds.left) / Math.max(1, bounds.width),
        (y - bounds.top) / Math.max(1, bounds.height),
      );
    }
    this.animationFrame = 0;
    if (
      !this.capsuleOnlyUpdate &&
      this.accumulatedFrames > 0 &&
      this.accumulatedFrames >= this.options.maxAccumulation
    ) return;

    const started = performance.now();
    const gl = this.gl;
    const writeTarget = 1 - this.readTarget;
    const { width, height } = this.canvas;
    const currentCapsule = this.capsuleVisible ? this.capsuleRect : null;
    const affectedCapsule = currentCapsule ?? this.previousCapsuleRect;
    let traceBounds = null;

    gl.disable(gl.BLEND);
    gl.viewport(0, 0, width, height);
    gl.bindVertexArray(this.vertexArray);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.targets[writeTarget].framebuffer);
    if (this.capsuleOnlyUpdate && affectedCapsule) {
      traceBounds = capsuleTraceBounds(
        affectedCapsule,
        this.previousCapsuleRect ?? affectedCapsule,
        width,
        height,
      );
      const [left, bottom, right, top] = traceBounds;
      const lastBounds = this.lastTraceBounds ?? [0, 0, width, height];
      // The targets can differ only within lastBounds. The trace overwrites its entire scissor.
      if (
        lastBounds[0] < left || lastBounds[1] < bottom ||
        lastBounds[2] > right || lastBounds[3] > top
      ) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.targets[this.readTarget].framebuffer);
        gl.blitFramebuffer(...lastBounds, ...lastBounds, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      }
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(left, bottom, right - left, top - bottom);
    }
    // Keep moving frames immediate. Share work in a stationary pair only
    // while callbacks are arriving within one and a half 60 Hz intervals.
    const canPair = timestamp - this.lastDrawTime <= 25 && !this.capsuleOnlyUpdate && !currentCapsule;
    const frameCount = canPair && this.accumulatedFrames > 0
      ? Math.min(2, Math.ceil(this.options.maxAccumulation - this.accumulatedFrames))
      : 1;
    this.applyUniforms(frameCount);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (traceBounds) gl.disable(gl.SCISSOR_TEST);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(this.displayProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.targets[writeTarget].texture);
    gl.uniform1i(this.displayTextureUniform, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    this.readTarget = writeTarget;
    this.lastTraceBounds = traceBounds;
    this.renderedCapsuleRect = currentCapsule;
    if (this.capsuleOnlyUpdate) {
      this.capsuleAccumulatedFrames = Math.min(
        this.options.capsuleMaxAccumulation,
        this.capsuleAccumulatedFrames + 1,
      );
    } else {
      this.accumulatedFrames = Math.min(
        this.options.maxAccumulation,
        this.accumulatedFrames + frameCount,
      );
    }
    this.lastDrawTime = timestamp;
    this.lastFrameMs = performance.now() - started;

    const needsMoreFrames = this.capsuleOnlyUpdate
      ? this.capsuleAccumulatedFrames < this.options.capsuleMaxAccumulation
      : this.accumulatedFrames < this.options.maxAccumulation;
    if (needsMoreFrames) {
      this.scheduleDraw();
    } else if (this.capsuleOnlyUpdate) {
      this.capsuleOnlyUpdate = false;
      this.previousCapsuleRect = null;
    }
    if (timestamp - this.lastStatsTime > 250) {
      this.lastStatsTime = timestamp;
      this.options.onStats?.(this.getStats());
    }
  };

  resetAccumulation() {
    if (!this.supported || this.disposed) return;
    this.capsuleOnlyUpdate = false;
    this.capsuleAccumulatedFrames = 0;
    this.previousCapsuleRect = null;
    this.accumulatedFrames = 0;
    this.scheduleDraw();
  }

  resetCapsuleAccumulation() {
    if (!this.supported || this.disposed) return;
    // Finish the first full pass after a scene change before restoring a subregion.
    if (this.accumulatedFrames === 0) {
      this.scheduleDraw();
      return;
    }
    // Several pointer updates can arrive before any of them reaches the framebuffer.
    this.previousCapsuleRect = this.renderedCapsuleRect;
    this.capsuleOnlyUpdate = true;
    this.capsuleAccumulatedFrames = 0;
    this.scheduleDraw();
  }

  getStats() {
    return {
      supported: this.supported,
      renderer: "WebGL2 analytic path tracing",
      accumulatedFrames: this.accumulatedFrames,
      pathsPerPixel: this.options.pathsPerPixel,
      capsulePathsPerPixel: this.options.capsulePathsPerPixel,
      capsuleAccumulatedFrames: this.capsuleAccumulatedFrames,
      capsuleMaxAccumulation: this.options.capsuleMaxAccumulation,
      frameMs: this.lastFrameMs,
      pixelRatio: this.pixelRatio,
      performanceProfile: this.options.mobileProfile ? "mobile" : "desktop",
      blurSampleCount: this.options.blurSampleCount,
      targetPrecision: this.targetFormat === this.gl?.RGBA16F ? "rgba16f" : "rgba8",
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.detachEvents();
    cancelAnimationFrame(this.animationFrame);
    clearTimeout(this.captureTimer);
    this.lastContrastSamples = null;
    this.capture?.dispose();
    if (!this.gl) return;

    const gl = this.gl;
    this.targets.forEach(({ texture, framebuffer }) => {
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
    });
    for (const { scene, mask } of this.sources) {
      gl.deleteTexture(scene.texture);
      gl.deleteTexture(mask.texture);
    }
    this.sources.length = 0;
    if (this.vertexBuffer) gl.deleteBuffer(this.vertexBuffer);
    if (this.vertexArray) gl.deleteVertexArray(this.vertexArray);
    if (this.traceProgram) gl.deleteProgram(this.traceProgram);
    if (this.displayProgram) gl.deleteProgram(this.displayProgram);
    this.targets = [];
  }
}
