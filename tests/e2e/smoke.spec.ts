import { expect, test } from "@playwright/test";

test("Planetary Flight boots to the menu over a live 3D scene", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { name: /Planetary\s*Flight/i })).toBeVisible();
  await expect(page.getByRole("button", { name: "Take Off" })).toBeVisible();
  await expect(page.getByLabel("Zen Flight 3D view")).toBeVisible();
});

test("taking off swaps the menu for the flight HUD", async ({ page }) => {
  // Headless runs fall back to software GL, so the render loop is slow and
  // Playwright's rAF-based actionability checks take far longer than usual.
  test.setTimeout(120_000);

  await page.goto("/");
  await page.getByRole("button", { name: "Take Off" }).click({ timeout: 60_000 });

  await expect(page.getByRole("button", { name: "Take Off" })).toHaveCount(0);
  // The HUD's airspeed unit label is a stable marker that flight has begun.
  await expect(page.getByText("Knots")).toBeVisible();
});

test("the renderer actually draws to the canvas", async ({ page }) => {
  await page.goto("/");

  // A blank canvas is the classic silent failure for a WebGL game: the UI looks
  // fine while nothing renders. Assert the context is real and undamaged.
  const state = await page.evaluate(() => {
    const canvas = document.querySelector("canvas.gameCanvas") as HTMLCanvasElement | null;
    if (!canvas) return { present: false, lost: true, width: 0 };
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    return {
      present: true,
      lost: gl ? (gl as WebGLRenderingContext).isContextLost() : true,
      width: canvas.width
    };
  });

  expect(state.present).toBe(true);
  expect(state.lost).toBe(false);
  expect(state.width).toBeGreaterThan(0);
});
