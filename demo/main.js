import { liquidGlass } from "../src/index.js";

const nav = document.querySelector("#bottomNav");
const status = document.querySelector("#renderStatus");
const statusText = document.querySelector("#renderStatusText");
const glassCanvas = document.querySelector("#liquidGlassNavCanvas");
const navItems = [...document.querySelectorAll(".nav-btn")];
const sections = [...document.querySelectorAll("[data-section]")];

function captureBackground(context, { width, height }) {
  const gradient = context.createRadialGradient(
    width * 0.28, height * 0.2, 0,
    width * 0.5, height * 0.5, width,
  );
  gradient.addColorStop(0, "#1b1428");
  gradient.addColorStop(0.45, "#14121a");
  gradient.addColorStop(1, "#101010");
  return gradient;
}

const glass = liquidGlass(nav, {
  canvas: glassCanvas,
  sceneRoot: ".page.active",
  captureBackground,
  onReady() {
    glassCanvas.dataset.renderer = "WebGL2 analytic path tracing";
    status.classList.add("is-ready");
    statusText.textContent = glassCanvas.dataset.performanceProfile === "mobile"
      ? "WebGL2 移动性能档 · 2 paths"
      : "WebGL2 参考导航运行中";
  },
  onError() {
    status.classList.add("is-error");
    statusText.textContent = "此浏览器不支持 WebGL2";
  },
});

function setActiveSection(id) {
  navItems.forEach((item) => {
    const active = item.dataset.target === id;
    item.classList.toggle("active", active);
    item.setAttribute("aria-pressed", String(active));
  });
}

navItems.forEach((item) => {
  item.addEventListener("click", () => {
    document.getElementById(item.dataset.target)?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
    setActiveSection(item.dataset.target);
  });
});

const sectionObserver = new IntersectionObserver(
  (entries) => {
    const visible = entries
      .filter((entry) => entry.isIntersecting)
      .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
    if (visible) setActiveSection(visible.target.dataset.section);
  },
  { threshold: [0.35, 0.55, 0.75] },
);

sections.forEach((section) => sectionObserver.observe(section));

window.addEventListener("beforeunload", () => {
  sectionObserver.disconnect();
  glass.dispose();
});
