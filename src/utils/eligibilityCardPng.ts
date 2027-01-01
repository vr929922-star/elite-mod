import { EligibilityCardInput } from '../types/webapp';

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let cur = text;
  while (cur.length > 1) {
    cur = cur.slice(0, -1);
    const candidate = cur.trimEnd() + '...';
    if (ctx.measureText(candidate).width <= maxWidth) return candidate;
  }
  return '...';
}

export function renderEligibilityCardDataUrl(
  input: EligibilityCardInput & { groupTitle?: string; botUsername?: string }
): string {
  const W = 1280;
  const H = 640;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const requiredMsgs = Math.max(0, Math.floor(input.messagesRequired));
  const completedMsgs = Math.max(0, Math.floor(input.messagesCompleted));
  const remainingMsgs = Math.max(0, requiredMsgs - completedMsgs);
  const totReqCh = Math.max(0, Math.floor(input.totalRequiredCount));
  const joinedCh = totReqCh > 0 ? Math.max(0, Math.min(totReqCh, Math.floor(input.joinedRequiredCount))) : 0;
  const channelsOk = totReqCh === 0 || joinedCh >= totReqCh;
  const missingChannels = Math.max(0, totReqCh - joinedCh);
  const isEligible = channelsOk && remainingMsgs === 0;
  const totalBonus =
    input.bonusChannelEntries + input.bonusMessageEntries + input.bonusInviteEntries;

  let ringPct = 100;
  let ringSub = 'Eligible';
  if (!isEligible) {
    if (requiredMsgs === 0 && totReqCh > 0) {
      ringPct = Math.round((joinedCh / totReqCh) * 100);
      ringSub = `${missingChannels} ch left`;
    } else if (requiredMsgs > 0 && totReqCh === 0) {
      ringPct = Math.min(99, Math.round((completedMsgs / requiredMsgs) * 100));
      ringSub = `${remainingMsgs} left`;
    } else if (requiredMsgs > 0 && totReqCh > 0) {
      const chRatio = joinedCh / totReqCh;
      const msgRatio = Math.min(1, completedMsgs / requiredMsgs);
      ringPct = Math.min(99, Math.round(((chRatio + msgRatio) / 2) * 100));
      ringSub = remainingMsgs > 0 ? `${remainingMsgs} left` : `${missingChannels} ch left`;
    }
  }

  // Deep burgundy-obsidian glassmorphic background matching the Mini App
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#2a0e19');
  bg.addColorStop(0.55, '#1d0911');
  bg.addColorStop(1, '#220a14');
  drawRoundedRect(ctx, 0, 0, W, H, 32);
  ctx.fillStyle = bg;
  ctx.fill();

  const glow = ctx.createRadialGradient(W * 0.2, H * 0.14, 30, W * 0.2, H * 0.14, 540);
  glow.addColorStop(0, 'rgba(208, 32, 82, 0.24)');
  glow.addColorStop(1, 'rgba(208, 32, 82, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // Header
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 30px Archivo, system-ui, sans-serif';
  ctx.fillText('Giveaway', 49, 68);
  const gwW = ctx.measureText('Giveaway').width;
  ctx.fillStyle = 'rgba(202, 184, 192, 0.9)';
  ctx.font = '400 30px "Public Sans", system-ui, sans-serif';
  ctx.fillText('Eligibility', 49 + gwW + 10, 68);

  const pillTxt = fitText(ctx, input.groupTitle || 'Giveaway', 380);
  ctx.font = '700 21px Archivo, system-ui, sans-serif';
  const pw = Math.max(120, ctx.measureText(pillTxt).width + 48);
  const px = W - 49 - pw;
  drawRoundedRect(ctx, px, 36, pw, 44, 22);
  ctx.fillStyle = '#c81e4f';
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(pillTxt, px + pw / 2, 58);

  // Inner frosted glass card
  drawRoundedRect(ctx, 49, 108, W - 98, 483, 30);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Handle + Prize
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 32px Archivo, system-ui, sans-serif';
  ctx.fillText(fitText(ctx, input.userHandle || input.userName || 'Participant', 680), 84, 174);

  const botLabel = input.botUsername?.trim()
    ? `@${input.botUsername.trim().replace(/^@/, '')}`
    : 'Quick Giveaways';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
  ctx.font = '500 22px "Public Sans", system-ui, sans-serif';
  ctx.fillText(
    fitText(ctx, `Prize: ${input.prizeLabel || 'Giveaway'}  ·  ${botLabel}`, 680),
    84,
    212
  );

  // Metric headline
  ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
  ctx.font = '500 23px "Public Sans", system-ui, sans-serif';
  let bigCount = `${completedMsgs}`;
  if (requiredMsgs > 0) {
    ctx.fillText('Messages completed', 84, 276);
    bigCount = !isEligible ? `${completedMsgs}/${requiredMsgs}` : `${completedMsgs}`;
  } else if (totReqCh > 0) {
    ctx.fillText('Required channels joined', 84, 276);
    bigCount = `${joinedCh}/${totReqCh}`;
  } else {
    ctx.fillText('Entry requirement', 84, 276);
    bigCount = 'Open';
  }

  ctx.fillStyle = '#ffffff';
  ctx.font = '700 92px Archivo, system-ui, sans-serif';
  ctx.fillText(bigCount, 84, 376);

  // Eligibility status line
  let statusText = 'Eligible to enter this giveaway';
  let statusColor = '#34e0a1';
  if (!isEligible) {
    if (!channelsOk && remainingMsgs > 0) {
      statusText = `Join ${missingChannels} channel${missingChannels === 1 ? '' : 's'} & send ${remainingMsgs} more msg${remainingMsgs === 1 ? '' : 's'}`;
      statusColor = '#fb7185';
    } else if (!channelsOk) {
      statusText = `Join ${missingChannels} required channel${missingChannels === 1 ? '' : 's'} to qualify`;
      statusColor = '#fb7185';
    } else {
      statusText = `${remainingMsgs} more message${remainingMsgs === 1 ? '' : 's'} needed to qualify`;
      statusColor = '#fda4af';
    }
  }
  ctx.fillStyle = statusColor;
  ctx.font = '600 28px "Public Sans", system-ui, sans-serif';
  ctx.fillText(fitText(ctx, statusText, 720), 84, 452);

  // Footer bonus breakdown line
  ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
  ctx.font = '500 22px "Public Sans", system-ui, sans-serif';
  const bonusLine = `Bonus entries: +${totalBonus}  (Messages +${input.bonusMessageEntries} · Channels +${input.bonusChannelEntries} · Invites +${input.bonusInviteEntries})`;
  ctx.fillText(fitText(ctx, bonusLine, 740), 84, 536);

  // Right Circular Percentage Progress Ring
  const cx = 1024;
  const cy = 348;
  const radius = 148;
  const strokeW = 28;

  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = strokeW;
  ctx.stroke();

  if (ringPct > 0) {
    const startAngle = -Math.PI / 2;
    const endAngle = startAngle + (Math.PI * 2 * ringPct) / 100;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, startAngle, endAngle);
    ctx.strokeStyle = isEligible ? '#34e0a1' : '#e11d48';
    ctx.lineWidth = strokeW;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 78px Archivo, system-ui, sans-serif';
  ctx.fillText(`${ringPct}%`, cx, cy - 12);

  ctx.fillStyle = isEligible ? '#34e0a1' : 'rgba(255, 255, 255, 0.65)';
  ctx.font = '500 25px "Public Sans", system-ui, sans-serif';
  ctx.fillText(ringSub, cx, cy + 48);

  return canvas.toDataURL('image/png');
}

export function renderNoActiveGiveawayCardDataUrl(
  logoImg?: HTMLImageElement | null,
  botUsername?: string
): string {
  const W = 1280;
  const H = 640;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#2a0e19');
  bg.addColorStop(0.55, '#1d0911');
  bg.addColorStop(1, '#220a14');
  drawRoundedRect(ctx, 0, 0, W, H, 40);
  ctx.fillStyle = bg;
  ctx.fill();

  const glow = ctx.createRadialGradient(W * 0.5, H * 0.3, 20, W * 0.5, H * 0.3, 520);
  glow.addColorStop(0, 'rgba(208, 32, 82, 0.24)');
  glow.addColorStop(1, 'rgba(208, 32, 82, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  drawRoundedRect(ctx, 52, 52, W - 104, H - 104, 34);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 2;
  ctx.stroke();

  const logoSize = 128;
  const logoX = (W - logoSize) / 2;
  const logoY = 132;
  const centerX = W / 2;
  const centerY = logoY + logoSize / 2;

  ctx.beginPath();
  ctx.arc(centerX, centerY, logoSize / 2 + 14, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(225, 29, 72, 0.48)';
  ctx.lineWidth = 2;
  ctx.stroke();

  if (logoImg && logoImg.complete && logoImg.naturalWidth > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(centerX, centerY, logoSize / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(logoImg, logoX, logoY, logoSize, logoSize);
    ctx.restore();
  } else {
    ctx.beginPath();
    ctx.arc(centerX, centerY, logoSize / 2, 0, Math.PI * 2);
    ctx.fillStyle = '#6c0019';
    ctx.fill();
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 44px Archivo, system-ui, sans-serif';
  ctx.fillText(
    fitText(ctx, 'No active GIVEAWAYS going on right now', W - 160),
    W / 2,
    356
  );

  const botLabel = botUsername?.trim()
    ? `@${botUsername.trim().replace(/^@/, '')}`
    : 'Quick Giveaways';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
  ctx.font = '500 26px "Public Sans", system-ui, sans-serif';
  ctx.fillText(botLabel, W / 2, 416);

  return canvas.toDataURL('image/png');
}
