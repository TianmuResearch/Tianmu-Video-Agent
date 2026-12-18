/** 手机预览的尺寸为 iframe 的 CSS 像素宽高。 */
export interface Device {
  name: string;
  w: number;
  h: number;
}

export const DEVICES: Device[] = [
  { name: "iPhone 15", w: 393, h: 852 },
  { name: "iPhone SE", w: 375, h: 667 },
  { name: "窄屏 360", w: 360, h: 780 },
];
