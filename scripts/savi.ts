import { chromium, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const OUT_DIR = path.join(process.cwd(), "notes");
fs.mkdirSync(OUT_DIR, { recursive: true });

const STORAGE_STATE_PATH = path.join(process.cwd(), "storage.json");

function slugify(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)+/g, "")
    .slice(0, 90);
}

function isoNow() {
  return new Date().toISOString();
}

async function expandAllSections(page: Page) {
  // Left nav container (tune if needed)
  const nav = page.locator("div[class*='CourseMenuWrapper'], nav, aside").first();
  await nav.waitFor({ state: "visible" });

  // We’ll repeatedly click “section titles” until the number of leaf links stops growing.
  // Section titles appear as a div with a title attribute in your screenshot.
  const sectionTitles = nav.locator('div[title^="Layer"], div[title^="Start"], div[title*=":"]');

  let prevLeafCount = -1;

  for (let pass = 0; pass < 10; pass++) {
    const leafLinks = nav.locator('a[class*="ChildrenLink"]');
    const leafCount = await leafLinks.count();

    if (leafCount === prevLeafCount) break;
    prevLeafCount = leafCount;

    const sectionCount = await sectionTitles.count();
    for (let i = 0; i < sectionCount; i++) {
      const sec = sectionTitles.nth(i);
      // Click section headers to expand. Some may already be expanded; clicking might collapse.
      // To reduce collapsing, you can check for an "expanded" attribute/class if present.
      // For now: click only if it has a nearby chevron indicating collapsed (hard to generalize),
      // so instead we do a gentler approach: hover+click only if it reveals more links next pass.
      await sec.click({ trial: true }).catch(() => {});
    }

    // Safer: click each once, then let render settle
    for (let i = 0; i < sectionCount; i++) {
      const sec = sectionTitles.nth(i);
      await sec.click().catch(() => {});
      await page.waitForTimeout(100);
    }
  }
}

async function collectLeafPages(page: Page) {
  const nav = page.locator("div[class*='CourseMenuWrapper'], nav, aside").first();
  await nav.waitFor({ state: "visible" });

  const links = nav.locator('a[class*="ChildrenLink"]');
  const count = await links.count();

  const items: Array<{ label: string; href: string }> = [];
  const seen = new Set<string>();

  for (let i = 0; i < count; i++) {
    const a = links.nth(i);
    const href = await a.getAttribute("href");
    if (!href) continue;

    // Resolve relative hrefs by using page.url() as base
    const abs = new URL(href, page.url()).toString();
    if (seen.has(abs)) continue;
    seen.add(abs);

    const label = (await a.innerText()).trim() || `page-${i + 1}`;
    items.push({ label, href: abs });
  }

  return items;
}

async function extractContentAsText(page: Page) {
  // Main content container (tune if needed)
  const main = page.locator('div[class*="MainContent"], main').first();
  await main.waitFor({ state: "visible" });

  // Prefer TipTap content if present
  const tiptap = page.locator(".tiptap.ProseMirror").first();
  if (await tiptap.count()) {
    return await tiptap.innerText();
  }

  // Fallback: main text
  return await main.innerText();
}

async function extractTitle(page: Page) {
  // Many pages have h1/h2 at top
  const heading = page.locator("h1, h2").first();
  const text = await heading.innerText().catch(() => "");
  return text.trim();
}

async function main() {
  const hasStorageState = fs.existsSync(STORAGE_STATE_PATH);
  console.log(`🔐 Storage state exists: ${hasStorageState}`);
  const browser = await chromium.launch({ headless: hasStorageState });
  console.log(`🚀 Browser launched (headless: ${hasStorageState})`);
  const context = await browser.newContext(
    hasStorageState
      ? {
          storageState: STORAGE_STATE_PATH,
        }
      : {}
  );
  const page = await context.newPage();

  console.log("📍 Navigating to classroom...");
  await page.goto("https://www.skool.com/savi-coach/classroom/b0f74e14", { waitUntil: "domcontentloaded" });

  if (!hasStorageState) {
    console.log("⏳ No storage.json found. Please log in in the opened browser window...");
    console.log("⏳ Once you're logged in and the classroom page is visible, the script will continue.");

    // Wait until nav exists (effectively: logged in). No timeout so you can take your time.
    await page.waitForSelector("text=Start Here", { timeout: 0 });

    await context.storageState({ path: STORAGE_STATE_PATH });
    console.log(`✅ Saved login state to ${STORAGE_STATE_PATH}`);
  } else {
    console.log("🔓 Using saved storage state");
    // Already authenticated via storageState; still ensure the content is ready.
    await page.waitForSelector("text=Start Here");
  }

  console.log("🌳 Expanding all sections...");
  // 1) Expand all sections so all subpage links are in DOM
  await expandAllSections(page);

  console.log("🔍 Collecting leaf pages...");
  // 2) Collect all leaf pages (labels + URLs)
  const pages = await collectLeafPages(page);
  console.log(`📄 Collected ${pages.length} leaf pages`);

  // 3) Visit each and save
  for (let i = 0; i < pages.length; i++) {
    const { label, href } = pages[i];
    console.log(`📄 Processing page ${i + 1}/${pages.length}: ${label} (${href})`);

    await page.goto(href, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(500); // let SPA settle

    const url = page.url();
    const title = (await extractTitle(page)) || label;
    console.log(`📝 Extracted title: ${title}`);

    const text = await extractContentAsText(page);
    console.log(`📋 Extracted text (${text.length} chars)`);

    const filename = `${String(i + 1).padStart(3, "0")}-${slugify(title)}.md`;
    const md = `---
title: "${title.replace(/"/g, '\\"')}"
url: "${url}"
scraped_at: "${isoNow()}"
---

# ${title}

${text}
`;

    fs.writeFileSync(path.join(OUT_DIR, filename), md, "utf8");
    console.log(`✅ Saved ${filename}`);
  }

  console.log("🔚 Closing browser");
  await browser.close();
  console.log("✅ Done");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
