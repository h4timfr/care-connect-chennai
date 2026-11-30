import { expect, test } from "./support/fixtures";
import { defaultState, ids } from "./support/mock-backend";

test("clinic profile loading reserves the viewport before showing its details", async ({
  page,
  backend,
}) => {
  await backend({}, { signedIn: false });
  await page.setViewportSize({ width: 375, height: 812 });
  let releaseClinics!: () => void;
  const clinicsReady = new Promise<void>((resolve) => {
    releaseClinics = resolve;
  });
  await page.route("**/rest/v1/clinics?*", async (route) => {
    await clinicsReady;
    await route.fallback();
  });
  try {
    await page.goto(`/clinics/${ids.clinicA}`);
    await expect(page.getByRole("status").filter({ hasText: "Loading clinic" })).toBeVisible();
    expect(
      await page
        .getByRole("contentinfo")
        .evaluate((footer) => footer.getBoundingClientRect().top - window.innerHeight),
    ).toBeGreaterThanOrEqual(0);
  } finally {
    releaseClinics();
  }

  await expect(page.getByRole("heading", { name: "Test Clinic A", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to clinics" })).toBeVisible();
});

test("a long clinic name and address remain readable without clipping at 320px", async ({
  page,
  backend,
}) => {
  const state = defaultState();
  const name = "SyntheticClinic".repeat(6);
  const address = "SyntheticAddress".repeat(9);
  state.clinics[0]!["name"] = name;
  state.clinics[0]!["address"] = address;
  await backend(state, { signedIn: false });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(`/clinics/${ids.clinicA}`);

  const heading = page.getByRole("heading", { name, exact: true });
  await expect(heading).toBeVisible();
  for (const content of [heading, page.getByText(address, { exact: true })]) {
    const clippedPixels = await content.evaluate((element) => {
      const text = document.createRange();
      text.selectNodeContents(element);
      const contentBounds = element.getBoundingClientRect();
      const textBounds = text.getBoundingClientRect();
      return Math.max(contentBounds.left - textBounds.left, textBounds.right - contentBounds.right);
    });
    expect(clippedPixels).toBeLessThanOrEqual(1);
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(1);
});
