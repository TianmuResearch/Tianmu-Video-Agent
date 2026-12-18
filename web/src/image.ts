import { t as uiText } from "./locale";
/** 把已加载的 <img> 降采样为 JPEG data URL */
function imgToDataUrl(img: HTMLImageElement, maxDim: number, quality: number): string {
  const { width, height } = img;
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error(uiText("无法创建画布"));
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", quality);
}

/** 读取图片文件并在浏览器端降采样为 JPEG data URL，控制体积。 */
export function fileToDownscaledDataUrl(
  file: File,
  maxDim = 1080,
  quality = 0.85,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        resolve(imgToDataUrl(img, maxDim, quality));
      } catch (e) {
        reject(e);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(uiText("图片读取失败")));
    };
    img.src = url;
  });
}

/**
 * 把一个图片 URL（如商品主图）降采样为 data URL。
 * 走同源 srcUrl（通常是 /api/proxy-image?url=…），canvas 才不会被跨域污染而无法导出。
 */
export function urlToDownscaledDataUrl(srcUrl: string, maxDim = 1080, quality = 0.85): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        resolve(imgToDataUrl(img, maxDim, quality));
      } catch (e) {
        reject(e);
      }
    };
    img.onerror = () => reject(new Error(uiText("图片读取失败")));
    img.src = srcUrl;
  });
}
