const { test, expect } = require("@playwright/test");
const { setupApp } = require("../helpers/test-setup");

// Regression for the theme-switch break Hiral recorded: switching styles must
// complete without a theme-restore ReferenceError, keep Dark-only label fixes
// off other styles, and clear runtime DEM sources after leaving 3D.
test.describe("Theme switching", () => {
  test.beforeEach(async ({ page }) => {
    await setupApp(page);
  });

  test("switching styles does not throw and keeps labels style-specific", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(String(err)));

    const check = async (styleName) =>
      page.evaluate(async (styleName) => {
        await setMapStyle(styleName);
        await new Promise((resolve) => setTimeout(resolve, 900));
        const layer = map.getLayer("place_city");
        return {
          style: _mapStyle,
          font: layer && map.getLayoutProperty("place_city", "text-font"),
          canvas: !!document.querySelector("#map canvas"),
          photoPins: !!map.getSource("photo-pins"),
        };
      }, styleName);

    const light = await check("light");
    expect(light.style).toBe("light");
    expect(light.canvas).toBe(true);
    expect(light.photoPins).toBe(true);
    expect(light.font).not.toEqual(["Noto Sans Bold"]);

    const dark = await check("dark");
    expect(dark.style).toBe("dark");
    expect(dark.canvas).toBe(true);
    expect(dark.photoPins).toBe(true);
    expect(dark.font).toEqual(["Noto Sans Bold"]);

    const lightAgain = await check("light");
    expect(lightAgain.style).toBe("light");
    expect(lightAgain.canvas).toBe(true);
    expect(lightAgain.photoPins).toBe(true);
    expect(lightAgain.font).not.toEqual(["Noto Sans Bold"]);

    expect(errors.filter((e) => e.includes("addPinLayers is not defined"))).toEqual([]);
  });

  test("leaving 3D removes runtime DEM sources for the next style", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(String(err)));

    await page.evaluate(async () => {
      await setMapStyle("terrain3d");
      await new Promise((resolve) => setTimeout(resolve, 1400));
    });
    const entered = await page.evaluate(() => ({
      terrain: !!map.getTerrain(),
      dem: !!map.getSource("terrain-dem"),
      hillshade: !!map.getSource("hillshade-dem"),
    }));
    expect(entered.terrain).toBe(true);
    expect(entered.dem).toBe(true);
    expect(entered.hillshade).toBe(true);

    await page.evaluate(async () => {
      await setMapStyle("light");
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });
    const left = await page.evaluate(() => ({
      terrain: !!map.getTerrain(),
      dem: !!map.getSource("terrain-dem"),
      hillshade: !!map.getSource("hillshade-dem"),
      canvas: !!document.querySelector("#map canvas"),
    }));
    expect(left.terrain).toBe(false);
    expect(left.dem).toBe(false);
    expect(left.hillshade).toBe(false);
    expect(left.canvas).toBe(true);

    await page.evaluate(async () => {
      await setMapStyle("terrain3d");
      await new Promise((resolve) => setTimeout(resolve, 1400));
    });
    const back = await page.evaluate(() => ({
      terrain: !!map.getTerrain(),
      dem: !!map.getSource("terrain-dem"),
      hillshade: !!map.getSource("hillshade-dem"),
      canvas: !!document.querySelector("#map canvas"),
    }));
    expect(back.terrain).toBe(true);
    expect(back.dem).toBe(true);
    expect(back.hillshade).toBe(true);
    expect(back.canvas).toBe(true);
    expect(errors).toEqual([]);
  });
});
