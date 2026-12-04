import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dialog, nativeImage } from 'electron';

const defaults = Object.freeze({ opacity: 0, wallpaperOpacity: 100, fit: 'cover', tone: 'auto' });
const maxFileBytes = 20 * 1024 * 1024;

function settingsOf(input = {}) {
  input ??= {};
  const percentage = (field) => Number.isFinite(input[field])
    ? Math.max(0, Math.min(100, Math.round(input[field]))) : defaults[field];
  return {
    opacity: percentage('opacity'),
    wallpaperOpacity: percentage('wallpaperOpacity'),
    fit: input.fit === 'contain' ? 'contain' : 'cover',
    tone: ['light', 'dark'].includes(input.tone) ? input.tone : 'auto',
  };
}

export class Appearance {
  constructor(directory) {
    this.file = join(directory, 'appearance.json');
    this.wallpaperFile = join(directory, 'wallpaper.jpg');
    this.settings = { ...defaults };
    this.wallpaper = null;
  }

  async load() {
    const [settings, picture] = await Promise.all([
      readFile(this.file, 'utf8').then(JSON.parse).catch(() => undefined),
      stat(this.wallpaperFile).then((file) => file.size <= maxFileBytes ? readFile(this.wallpaperFile) : null).catch(() => null),
    ]);
    this.settings = settingsOf(settings);
    if (picture) this.wallpaper = `data:image/jpeg;base64,${picture.toString('base64')}`;
  }

  view() {
    return { ...this.settings, hasWallpaper: Boolean(this.wallpaper) };
  }

  async update(input) {
    const result = settingsOf({ ...this.settings, ...input });
    await writeFile(`${this.file}.tmp`, JSON.stringify(result), { mode: 0o600 });
    await rename(`${this.file}.tmp`, this.file);
    this.settings = result;
    return this.view();
  }

  async choose(parent) {
    const choice = await dialog.showOpenDialog(parent, {
      title: '选择本机壁纸',
      properties: ['openFile'],
      filters: [{ name: '图像文件', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp'] }],
    });
    if (choice.canceled) return null;
    const path = choice.filePaths[0];
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.size > maxFileBytes) throw new Error('请选择 20 MB 以内的图片。');
    let picture = nativeImage.createFromBuffer(await readFile(path));
    if (picture.isEmpty()) throw new Error('无法读取此图片，请尝试 JPEG 或 PNG。');
    const { width, height } = picture.getSize();
    if (Math.max(width, height) > 2560) picture = picture.resize(width >= height ? { width: 2560, quality: 'best' } : { height: 2560, quality: 'best' });
    const jpeg = picture.toJPEG(88);
    await writeFile(`${this.wallpaperFile}.tmp`, jpeg, { mode: 0o600 });
    await rename(`${this.wallpaperFile}.tmp`, this.wallpaperFile);
    this.wallpaper = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    return this.wallpaper;
  }

  async clear() {
    await rm(this.wallpaperFile, { force: true });
    this.wallpaper = null;
  }
}
