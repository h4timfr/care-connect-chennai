import { expect, test } from "./support/fixtures";

const queues = [
  { name: "Clinic applications", table: "provider_applications", nameField: "clinic_name" },
  { name: "Doctor applications", table: "doctor_applications", nameField: "full_name" },
];

for (const queue of queues) {
  test(`${queue.name} keeps older submitted rows visible before loading recent history`, async ({
    page,
    backend,
  }) => {
    await backend({ platformAdmin: true });
    const pendingName = "Older application still awaiting review";
    const recentName = "Most recent resolved application";
    const rows = Array.from({ length: 201 }, (_, index) => ({
      id: `application-${index}`,
      [queue.nameField]:
        index === 200 ? pendingName : index === 0 ? recentName : `Resolved ${index}`,
      status: index === 200 ? "submitted" : "rejected",
      created_at: new Date(Date.UTC(2026, 0, 2, 10, -index)).toISOString(),
      contact_role: "owner",
      specialty_id: "general",
      consultation_fee: null,
    }));

    const requests: { status: string | null; limit: string | null }[] = [];
    await page.route(
      (url) =>
        url.origin === "https://careconnect-test.invalid" &&
        url.pathname === `/rest/v1/${queue.table}`,
      async (route) => {
        const request = route.request();
        if (request.method() !== "GET") return route.fallback();
        const params = new URL(request.url()).searchParams;
        const status = params.get("status");
        const limit = params.get("limit");
        requests.push({ status, limit });
        const matches =
          status === "eq.submitted" ? rows.filter((row) => row.status === "submitted") : rows;
        await route.fulfill({
          json: limit === null ? matches : matches.slice(0, Number(limit)),
          headers: { "access-control-allow-origin": "*" },
        });
      },
    );

    await page.goto("/admin");
    const tab = page.getByRole("tab", { name: queue.name });
    await tab.click();
    const panel = page.getByRole("tabpanel", { name: queue.name });
    await expect(tab).toHaveAccessibleDescription("Awaiting review: 1");
    await expect(panel.getByRole("heading", { name: pendingName })).toBeVisible();
    await expect(panel.getByRole("heading", { name: recentName })).toHaveCount(0);
    expect(requests).toEqual([{ status: "eq.submitted", limit: "200" }]);

    await panel.getByRole("button", { name: "Show all" }).click();
    await expect(panel.getByRole("heading", { name: recentName })).toBeVisible();
    await expect(tab).toHaveAccessibleDescription("Awaiting review: 1");
    expect(requests).toEqual([
      { status: "eq.submitted", limit: "200" },
      { status: null, limit: "200" },
    ]);

    await panel.getByRole("button", { name: "Show only open" }).click();
    await expect(panel.getByRole("heading", { name: pendingName })).toBeVisible();
    await expect(panel.getByRole("heading", { name: recentName })).toHaveCount(0);
  });
}
