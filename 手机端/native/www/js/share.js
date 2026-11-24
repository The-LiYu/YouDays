/* 优日 · 分享卡片：用 Canvas 画一张 1080×1350 的竖版图，交给系统分享或保存 */

const CARD_W = 1080;
const CARD_H = 1350;
const CARD_INK = '#2b231b';
const CARD_MUTED = '#8c7f6e';
const CARD_ACCENT = '#b06b52';

let shareObjectUrl = '';
let shareFileName = '';

function cardFont(size, weight) {
  return `${weight || 400} ${size}px "Noto Sans SC", "PingFang SC", "Microsoft YaHei", "Source Han Sans SC", sans-serif`;
}

function cardRoundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function cardWrap(ctx, text, maxWidth) {
  const chars = Array.from(String(text || ''));
  const lines = [];
  let line = '';
  chars.forEach((ch) => {
    const next = line + ch;
    if (line && ctx.measureText(next).width > maxWidth) {
      lines.push(line);
      line = ch;
    } else {
      line = next;
    }
  });
  if (line) lines.push(line);
  return lines;
}

function cardFitName(ctx, text, maxWidth, maxLines) {
  for (let size = 84; size >= 48; size -= 4) {
    ctx.font = cardFont(size, 700);
    const lines = cardWrap(ctx, text, maxWidth);
    if (lines.length <= maxLines && lines.every((line) => ctx.measureText(line).width <= maxWidth)) {
      return { size, lines };
    }
  }
  ctx.font = cardFont(48, 700);
  return { size: 48, lines: cardWrap(ctx, text, maxWidth).slice(0, maxLines) };
}

function drawShareCard(ev) {
  const canvas = document.createElement('canvas');
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');
  const info = infoOf(ev);
  const path = catPathOf(ev);
  const shown = eventWhen(ev);
  const lunar = lunarMarkOf(ev, shown);
  const repeating = isRepeating(ev);

  /* 背景：暖米色渐变 + 两团很淡的圆，保持和 App 一致的暖色层次 */
  const bg = ctx.createLinearGradient(0, 0, CARD_W, CARD_H);
  bg.addColorStop(0, '#f8f3ea');
  bg.addColorStop(0.55, '#f3ebdd');
  bg.addColorStop(1, '#ebdfcc');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  ctx.fillStyle = 'rgba(255, 249, 238, 0.55)';
  ctx.beginPath();
  ctx.arc(940, 210, 300, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(214, 170, 145, 0.12)';
  ctx.beginPath();
  ctx.arc(120, 1180, 360, 0, Math.PI * 2);
  ctx.fill();

  /* 里面的卡片 */
  ctx.save();
  ctx.shadowColor = 'rgba(90, 65, 40, 0.16)';
  ctx.shadowBlur = 44;
  ctx.shadowOffsetY = 18;
  ctx.fillStyle = '#fffbf3';
  cardRoundRect(ctx, 64, 64, CARD_W - 128, CARD_H - 128, 56);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = 'rgba(198, 176, 148, 0.38)';
  ctx.lineWidth = 2;
  cardRoundRect(ctx, 64, 64, CARD_W - 128, CARD_H - 128, 56);
  ctx.stroke();

  /* 顶部：优日字样 + 分类 */
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = CARD_INK;
  ctx.font = cardFont(46, 700);
  ctx.fillText('优日', 132, 196);
  ctx.fillStyle = 'rgba(140, 127, 110, 0.85)';
  ctx.font = cardFont(19, 500);
  ctx.fillText('Y O U R I', 132, 238);

  const catName = path.text.split(' / ').pop();
  ctx.font = cardFont(26, 500);
  const catWidth = ctx.measureText(catName).width;
  const catX = CARD_W - 132 - catWidth;
  ctx.fillStyle = path.color || CARD_ACCENT;
  ctx.beginPath();
  ctx.arc(catX - 22, 184, 8, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(90, 74, 56, 0.72)';
  ctx.fillText(catName, catX, 194);

  /* 中间：天数 */
  ctx.textAlign = 'center';
  const centerX = CARD_W / 2;
  ctx.fillStyle = CARD_MUTED;
  ctx.font = cardFont(34, 500);
  const label = info.kind === 'today' ? '就 是 今 天' : info.kind === 'count' ? '还 有' : '已 经 过 去';
  ctx.fillText(label, centerX, 500);

  if (info.kind === 'today') {
    ctx.fillStyle = CARD_INK;
    ctx.font = cardFont(210, 700);
    ctx.fillText('今天', centerX, 760);
  } else {
    const value = String(Math.abs(info.days));
    const valueSize = value.length >= 4 ? 168 : value.length === 3 ? 200 : 236;
    ctx.font = cardFont(valueSize, 700);
    const valueWidth = ctx.measureText(value).width;
    ctx.font = cardFont(66, 500);
    const unitWidth = ctx.measureText('天').width;
    const gap = 18;
    const startX = centerX - (valueWidth + gap + unitWidth) / 2;
    ctx.textAlign = 'left';
    ctx.fillStyle = CARD_INK;
    ctx.font = cardFont(valueSize, 700);
    ctx.fillText(value, startX, 740);
    ctx.fillStyle = CARD_MUTED;
    ctx.font = cardFont(66, 500);
    ctx.fillText('天', startX + valueWidth + gap, 740);
    ctx.textAlign = 'center';
  }

  /* 名称：最多两行，字号自适应 */
  const nameY = 872;
  const fit = cardFitName(ctx, ev.name, 780, 2);
  ctx.fillStyle = CARD_INK;
  ctx.font = cardFont(fit.size, 700);
  const lineHeight = fit.size * 1.28;
  const blockTop = nameY - (fit.lines.length - 1) * lineHeight;
  fit.lines.forEach((line, i) => {
    ctx.fillText(line, centerX, blockTop + i * lineHeight);
  });

  /* 分隔线 */
  ctx.strokeStyle = 'rgba(198, 176, 148, 0.6)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(centerX - 70, 1016);
  ctx.lineTo(centerX + 70, 1016);
  ctx.stroke();

  /* 日期与重复 */
  ctx.fillStyle = 'rgba(70, 58, 44, 0.86)';
  ctx.font = cardFont(40, 500);
  ctx.fillText(fullDateWeek(shown), centerX, 1086);

  ctx.fillStyle = CARD_MUTED;
  ctx.font = cardFont(28, 400);
  const rule = repeating ? `${repeatDetailText(ev, shown)}${info.kind === 'count' && info.next ? ` · 下次 ${shortDate(info.next)}` : ''}` : '一次性日子';
  ctx.fillText(rule, centerX, 1142);

  if (lunar) {
    ctx.fillStyle = 'rgba(176, 107, 82, 0.82)';
    ctx.font = cardFont(28, 500);
    ctx.fillText(lunar.replace(/^农历/, '农历 '), centerX, 1196);
  }

  if (ev.note) {
    ctx.fillStyle = 'rgba(120, 106, 88, 0.7)';
    ctx.font = cardFont(24, 400);
    const noteLines = cardWrap(ctx, ev.note, 760).slice(0, 2);
    noteLines.forEach((line, i) => ctx.fillText(line, centerX, (lunar ? 1242 : 1196) + i * 34));
  }

  /* 页脚水印，很淡 */
  ctx.fillStyle = 'rgba(150, 132, 108, 0.32)';
  ctx.font = cardFont(22, 500);
  ctx.fillText('优 日 · Y O U R I', centerX, CARD_H - 108);

  return canvas;
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('生成图片失败'));
    }, 'image/png');
  });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
    reader.readAsDataURL(blob);
  });
}

function openShareLayer(blob, filename) {
  if (shareObjectUrl) URL.revokeObjectURL(shareObjectUrl);
  shareObjectUrl = URL.createObjectURL(blob);
  shareFileName = filename;
  const img = $('#shareImage');
  if (img) img.src = shareObjectUrl;
  openLayer($('#shareLayer'));
}

function closeShareLayer() {
  closeLayer($('#shareLayer'));
}

function saveShareImage() {
  if (!shareObjectUrl) return;
  const a = document.createElement('a');
  a.href = shareObjectUrl;
  a.download = shareFileName || 'youri-card.png';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('图片已开始下载');
}

async function shareEventCard(ev) {
  let blob;
  try {
    const canvas = drawShareCard(ev);
    blob = await canvasToBlob(canvas);
  } catch (err) {
    toast('生成分享卡片失败');
    return;
  }
  const filename = `youri-card-${backupStamp()}.png`;
  const plugins = (window.Capacitor && window.Capacitor.Plugins) || {};

  /* 手机 App：写进缓存目录，再交给系统分享面板 */
  if (plugins.Filesystem && plugins.Share) {
    try {
      const base64 = await blobToBase64(blob);
      await plugins.Filesystem.writeFile({ path: filename, data: base64, directory: 'CACHE' });
      const res = await plugins.Filesystem.getUri({ path: filename, directory: 'CACHE' });
      await plugins.Share.share({
        title: `${ev.name} · 优日`,
        text: `${ev.name} · ${fullDateWeek(eventWhen(ev))}`,
        files: [res.uri],
        dialogTitle: '分享到'
      });
      return;
    } catch (err) {
      /* 分享面板取消或插件异常时，退回预览层 */
    }
  }

  /* 浏览器：系统支持分享文件就直接分享 */
  try {
    const file = new File([blob], filename, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: `${ev.name} · 优日` });
      return;
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
  }

  openShareLayer(blob, filename);
  toast('卡片已生成，可长按保存');
}
