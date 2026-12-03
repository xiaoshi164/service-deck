import type { GroupScenarioRunRecord } from '../../shared/types';
import {
  buildReportFileName,
  renderGroupScenarioReportHtml,
} from '../../shared/groupScenarioReportHtml';

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to encode screenshot blob'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

async function fetchImageAsDataUrl(url: string): Promise<string | null> {
  try {
    const resp = await fetch(url, { credentials: 'same-origin' });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    return await blobToDataUrl(blob);
  } catch {
    return null;
  }
}

export async function exportGroupScenarioReportHtml(
  run: GroupScenarioRunRecord
): Promise<{ fileName: string; embeddedCount: number; totalShots: number }> {
  const uniqueUrls = Array.from(new Set(run.screenshots.map((s) => s.url).filter(Boolean)));
  const embeddedImagesByUrl: Record<string, string> = {};

  await Promise.all(
    uniqueUrls.map(async (url) => {
      const dataUrl = await fetchImageAsDataUrl(url);
      if (dataUrl) {
        embeddedImagesByUrl[url] = dataUrl;
      }
    })
  );

  const html = renderGroupScenarioReportHtml(run, embeddedImagesByUrl);
  const fileName = buildReportFileName(run);
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const objUrl = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = objUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(objUrl), 2000);

  return {
    fileName,
    embeddedCount: Object.keys(embeddedImagesByUrl).length,
    totalShots: run.screenshots.length,
  };
}
