import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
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
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${route} should fit the viewport`).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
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

test("creates a project and imports reviewed Obsidian notes", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/projects/?new=1");
  await page.getByRole("radio", { name: /^New repository/ }).check();
  await page.getByRole("button", { name: "Continue" }).click();
  const project = `vault-${testInfo.project.name}`;
  await page.getByRole("textbox", { name: /^Name/ }).fill(project);
  await page.getByRole("button", { name: "Create repository", exact: true }).click();
  await page.getByRole("link", { name: new RegExp(project) }).click();
  await expect(page.getByRole("heading", { name: project, exact: true })).toBeVisible();

  const vault = testInfo.outputPath("Test Vault");
  await mkdir(path.join(vault, "Work"), { recursive: true });
  await mkdir(path.join(vault, ".obsidian"), { recursive: true });
  await writeFile(path.join(vault, "Work", "Überblick.md"), "# Overview\n\nKeep the review notes here.\n");
  await writeFile(path.join(vault, "Work", "secret.md"), "github_pat_" + "a".repeat(60));
  await writeFile(path.join(vault, ".obsidian", "settings.md"), "Vault metadata.");
  await page.goto("/memory/import/");
  await page.getByRole("radio", { name: /^Obsidian vault/ }).check();
  await page.locator("input[webkitdirectory]").setInputFiles(vault);
  await expect(page.getByText("2 notes · 1 skipped", { exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: /Destination for .*obsidian/ })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Destination for Test Vault/Work", exact: true }).selectOption({ label: project });
  await page.getByRole("button", { name: "Review notes", exact: true }).click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByText("Contains a likely secret")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Import Work/secret.md", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Import 1 note", exact: true }).click();
  await expect(page.getByText("1 accepted · 0 skipped · 0 remaining")).toBeVisible();
  await expect(page.getByText("1 queued for extraction · 0 skipped")).toBeVisible();
});

test("uses high-contrast accent icons and dismisses notifications", async ({ page }) => {
  await signIn(page);
  await page.getByText("Active sessions", { exact: true }).waitFor();
  await expect(page.getByText("Live connection", { exact: true })).toHaveCount(0);
  const logo = page.getByRole("link", { name: "Rootdeck overview" }).locator("img");
  expect(await logo.evaluate((image) => getComputedStyle(image.parentElement!).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  const active = page.getByRole("link", { name: /Active sessions/ }).locator(".rd-icon-tile");
  const contrast = await active.evaluate((element) => {
    const luminance = (color: string) => {
      const channels = color.match(/\d+/g)!.slice(0, 3).map((value) => Number(value) / 255);
      const [red, green, blue] = channels.map((value) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
      return .2126 * red! + .7152 * green! + .0722 * blue!;
    };
    const foreground = luminance(getComputedStyle(element.querySelector("svg")!).color);
    const background = luminance(getComputedStyle(element).backgroundColor);
    return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
  });
  expect(contrast).toBeGreaterThan(4.5);

  const notifications = page.getByRole("button", { name: /^Notifications/ });
  await notifications.click();
  const dialog = page.getByRole("dialog", { name: "Notifications" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  await expect(dialog).toBeHidden();
  await notifications.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("groups settings and keeps the GitHub deep link working", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings/#github");
  const navigation = page.getByRole("navigation", { name: "Settings sections" });
  await expect(navigation.getByRole("link", { name: "Integrations" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Dashboard password" })).toHaveCount(0);
  await navigation.getByRole("link", { name: "Access & security" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard password" })).toBeVisible();
  await navigation.getByRole("link", { name: "Workstation" }).click();
  await expect(page.getByRole("heading", { name: "Metrics collection" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "GitHub", exact: true })).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Dashboard password" })).toBeVisible();
});

test("imports every selected folder into General memories without a project", async ({ page }, testInfo) => {
  await signIn(page);
  const vault = testInfo.outputPath("Shared Vault");
  for (const folder of ["Research", "References"]) {
    await mkdir(path.join(vault, folder), { recursive: true });
    await writeFile(path.join(vault, folder, "Notes.md"), `# ${folder}`);
  }
  await page.goto("/memory/import/");
  await page.getByRole("radio", { name: /^Obsidian vault/ }).check();
  await page.locator("input[webkitdirectory]").setInputFiles(vault);
  await page.getByLabel("Set destination for all folders").selectOption({ label: "General memories" });
  await expect(page.getByRole("combobox", { name: "Destination for Shared Vault/Research" })).toHaveValue("general");
  await expect(page.getByRole("combobox", { name: "Destination for Shared Vault/References" })).toHaveValue("general");
  await page.getByRole("button", { name: "Review notes" }).click();
  await page.getByRole("button", { name: "Import 2 notes" }).click();
  await expect(page.getByText("2 accepted · 0 skipped · 0 remaining")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open Memory" })).toHaveAttribute("href", "/memory/?bank=rootdeck%3A%3Ageneral");
});
