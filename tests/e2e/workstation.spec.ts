import { expect, test, type Page } from "@playwright/test";

const password = "rootdeck-local-browser-test";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
}

test("all dashboard routes render with authenticated backend data", async ({ page }) => {
  await signIn(page);
  for (const [route, heading] of [
    ["projects", "Projects"], ["usage", "AI usage"], ["memory", "Memory"],
    ["infrastructure", "Infrastructure"], ["services", "Services"], ["backups", "Backups"],
    ["activity", "Activity"], ["settings", "Settings"],
  ]) {
    const response = await page.goto(`/${route}/`);
    expect(response?.ok()).toBe(true);
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
  }
});

test("starts and reattaches to a live terminal after losing connectivity", async ({ page, context }, testInfo) => {
  test.setTimeout(60_000);
  await signIn(page);
  await page.goto("/sessions/?new=1");
  await page.getByRole("radio", { name: /^Terminal/ }).check();
  await page.getByRole("button", { name: "Continue" }).click();
  const name = `Browser session ${testInfo.project.name}`;
  await page.getByLabel("Name", { exact: true }).fill(name);
  const created = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/v1/sessions" && response.request().method() === "POST",
    { timeout: 25_000 },
  );
  await page.getByRole("button", { name: "Start session", exact: true }).click();
  expect((await created).status()).toBe(201);
  await expect(page).toHaveURL(/\/terminal\/\?session=/, { timeout: 15_000 });
  await expect(page.getByText("Attached", { exact: true })).toBeVisible({ timeout: 15_000 });
  const url = page.url();
  const sessionId = new URL(url).searchParams.get("session");
  const output = async () => {
    const response = await page.request.get(`/api/v1/sessions/${sessionId}/output`);
    return (await response.json()).output as string;
  };
  const terminal = page.locator("textarea.xterm-helper-textarea");
  await terminal.focus();
  await page.keyboard.type("export ROOTDECK_RECONNECT=survived; echo ROOTDECK_READY");
  if (testInfo.project.name === "iphone") await page.getByRole("button", { name: "Enter", exact: true }).tap();
  else await page.keyboard.press("Enter");
  await expect.poll(async () => (await output()).split("\n").map((line) => line.trim())).toContain("ROOTDECK_READY");
  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.locator("main").getByText(/^(Connecting|Reconnecting)$/)).toBeVisible({ timeout: 20_000 });
  await context.setOffline(false);
  await expect(page.getByText("Attached", { exact: true })).toBeVisible({ timeout: 30_000 });
  await terminal.focus();
  await page.keyboard.type('printf "result:%s\\n" "$ROOTDECK_RECONNECT"');
  await page.keyboard.press("Enter");
  await expect.poll(output).toContain("result:survived");
  await page.goto("/sessions/");
  await expect(page.getByRole("link", { name })).toBeVisible();
});
