// ABOUTME: Checks that the marketing site's logotype matches the app's sidebar brand.
// ABOUTME: Compares typeface, tracking, icon box shape and color, and icon artwork on every site page.

import { test, expect, Page } from '@playwright/test';

const SITE = 'http://localhost:7797';
const PAGES = ['/', '/faq.html', '/releases.html', '/press.html', '/roadmap.html', '/privacy.html', '/terms.html', '/link.html'];

interface Logotype {
  fontFamily: string;
  fontWeight: string;
  trackingRatio: number;
  boxColor: string;
  boxRadiusRatio: number;
  iconRatio: number;
  iconStrokeWidth: string;
  iconShapes: string;
}

async function readLogotype(page: Page, wordmark: string, box: string): Promise<Logotype> {
  return page.evaluate(([wordmarkSel, boxSel]) => {
    const word = document.querySelector(wordmarkSel) as HTMLElement;
    const boxEl = document.querySelector(boxSel) as HTMLElement;
    const svg = boxEl.querySelector('svg') as SVGSVGElement;
    const w = getComputedStyle(word);
    const b = getComputedStyle(boxEl);
    const shapes = Array.from(svg.children).map(el =>
      [el.tagName, ...Array.from(el.attributes).filter(a => !['class', 'style'].includes(a.name)).map(a => `${a.name}=${a.value}`).sort()].join(' ')
    );
    return {
      fontFamily: w.fontFamily,
      fontWeight: w.fontWeight,
      trackingRatio: parseFloat(w.letterSpacing) / parseFloat(w.fontSize),
      boxColor: b.backgroundColor,
      boxRadiusRatio: parseFloat(b.borderTopLeftRadius) / boxEl.getBoundingClientRect().width,
      iconRatio: svg.getBoundingClientRect().width / boxEl.getBoundingClientRect().width,
      iconStrokeWidth: svg.getAttribute('stroke-width') || getComputedStyle(svg).strokeWidth,
      iconShapes: shapes.join('\n'),
    };
  }, [wordmark, box]);
}

test.describe('Site logotype matches the app', () => {
  let app: Logotype;

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    await page.goto('/');
    await page.waitForSelector('.app');
    app = await readLogotype(page, '.sidebar-header .brand', '.sidebar-header .brand-icon-box');
    await page.close();
  });

  for (const path of PAGES) {
    test(`logotype on ${path}`, async ({ page }) => {
      await page.goto(SITE + path);
      const site = await readLogotype(page, '.nav-wordmark', '.nav-logo');
      expect(site.fontFamily.split(',')[0]).toBe(app.fontFamily.split(',')[0]);
      expect(site.fontWeight).toBe(app.fontWeight);
      expect(site.trackingRatio).toBeCloseTo(app.trackingRatio, 3);
      expect(site.boxColor).toBe(app.boxColor);
      expect(site.boxRadiusRatio).toBeCloseTo(app.boxRadiusRatio, 2);
      expect(site.iconRatio).toBeCloseTo(app.iconRatio, 2);
      expect(site.iconStrokeWidth).toBe(app.iconStrokeWidth);
      expect(site.iconShapes).toBe(app.iconShapes);
    });
  }
});
