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
  const H = 568;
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

  // Deep burgundy borderless background matching Rank & Host Stats cards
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
  ctx.font = '700 32px Archivo, system-ui, sans-serif';
  ctx.fillText('Giveaway', 49, 73);
  const gwW = ctx.measureText('Giveaway').width;
  ctx.fillStyle = 'rgba(202, 184, 192, 0.9)';
  ctx.font = '400 32px "Public Sans", system-ui, sans-serif';
  ctx.fillText('Eligibility', 49 + gwW + 10, 73);

  const pillTxt = fitText(ctx, input.groupTitle || 'Giveaway', 380);
  ctx.font = '700 21px Archivo, system-ui, sans-serif';
  const pw = Math.max(120, ctx.measureText(pillTxt).width + 48);
  const px = W - 49 - pw;
  drawRoundedRect(ctx, px, 40, pw, 44, 22);
  ctx.fillStyle = '#c81e4f';
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(pillTxt, px + pw / 2, 62);

  // Top hero glass card (borderless)
  drawRoundedRect(ctx, 49, 113, W - 98, 242, 30);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.fill();

  // Ringed initials avatar
  const acx = 161;
  const acy = 234;
  ctx.beginPath();
  ctx.arc(acx, acy, 76, 0, Math.PI * 2);
  ctx.strokeStyle = isEligible ? 'rgba(52, 224, 161, 0.78)' : 'rgba(225, 29, 72, 0.75)';
  ctx.lineWidth = 4;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(acx, acy, 70, 0, Math.PI * 2);
  ctx.fillStyle = '#6c0019';
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 44px Archivo, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText((input.avatarInitials || 'U').slice(0, 2).toUpperCase(), acx, acy + 2);

  // Identity + Prize + Status badge
  const tx = 268;
  const maxInfoW = 640;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 44px Archivo, system-ui, sans-serif';
  ctx.fillText(fitText(ctx, input.userHandle || input.userName || 'Participant', maxInfoW), tx, 200);

  const botLabel = input.botUsername?.trim()
    ? `@${input.botUsername.trim().replace(/^@/, '')}`
    : 'Quick Giveaways';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
  ctx.font = '500 23px "Public Sans", system-ui, sans-serif';
  ctx.fillText(
    fitText(ctx, `Prize: ${input.prizeLabel || 'Giveaway'}  ·  ${botLabel}`, maxInfoW),
    tx,
    240
  );

  let statusText = 'Eligible to enter this giveaway';
  let statusColor = '#34e0a1';
  let badgeBg = 'rgba(52, 224, 161, 0.14)';
  if (!isEligible) {
    badgeBg = 'rgba(225, 29, 72, 0.18)';
    if (!channelsOk && remainingMsgs > 0) {
      statusText = `Join ${missingChannels} channel${missingChannels === 1 ? '' : 's'} & send ${remainingMsgs} more msg${remainingMsgs === 1 ? '' : 's'}`;
      statusColor = '#fda4af';
    } else if (!channelsOk) {
      statusText = `Join ${missingChannels} required channel${missingChannels === 1 ? '' : 's'} to qualify`;
      statusColor = '#fda4af';
    } else {
      statusText = `${remainingMsgs} more message${remainingMsgs === 1 ? '' : 's'} needed to qualify`;
      statusColor = '#fda4af';
    }
  }
  ctx.font = '700 21px "Public Sans", system-ui, sans-serif';
  const fitStatus = fitText(ctx, statusText, maxInfoW - 48);
  const bw = ctx.measureText(fitStatus).width + 48;
  const by = 266;
  drawRoundedRect(ctx, tx, by, bw, 44, 22);
  ctx.fillStyle = badgeBg;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(tx + 22, by + 22, 6, 0, Math.PI * 2);
  ctx.fillStyle = statusColor;
  ctx.fill();
  ctx.fillStyle = statusColor;
  ctx.textBaseline = 'middle';
  ctx.fillText(fitStatus, tx + 36, by + 22);

  // Right Circular Percentage Progress Ring (generous inner padding)
  const rcx = 1084;
  const rcy = 234;
  const radius = 84;
  const strokeW = 16;

  ctx.beginPath();
  ctx.arc(rcx, rcy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = strokeW;
  ctx.stroke();

  if (ringPct > 0) {
    const startAngle = -Math.PI / 2;
    const endAngle = startAngle + (Math.PI * 2 * ringPct) / 100;
    ctx.beginPath();
    ctx.arc(rcx, rcy, radius, startAngle, endAngle);
    ctx.strokeStyle = isEligible ? '#34e0a1' : '#e11d48';
    ctx.lineWidth = strokeW;
    ctx.stroke();
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  const pctStr = `${ringPct}%`;
  ctx.font = `700 ${pctStr.length >= 4 ? 38 : 44}px Archivo, system-ui, sans-serif`;
  ctx.fillText(pctStr, rcx, rcy - 10);

  ctx.fillStyle = isEligible ? '#34e0a1' : 'rgba(255, 255, 255, 0.65)';
  ctx.font = '500 17px "Public Sans", system-ui, sans-serif';
  ctx.fillText(fitText(ctx, ringSub, 128), rcx, rcy + 26);

  // Bottom 3 stat tiles
  const gap = 20;
  const left = 49;
  const cardW = Math.floor((W - 98 - gap * 2) / 3);
  const y1 = 376;
  const cardH = 155;

  const tiles = [
    {
      label: 'Messages',
      val: requiredMsgs > 0 ? (completedMsgs >= requiredMsgs ? `${completedMsgs}` : `${completedMsgs}/${requiredMsgs}`) : `${completedMsgs}`,
      sub: requiredMsgs > 0 ? (completedMsgs >= requiredMsgs ? 'requirement met' : `${remainingMsgs} more needed`) : 'no message gate',
      icon: 'chat' as const,
    },
    {
      label: 'Channels',
      val: totReqCh > 0 ? `${joinedCh}/${totReqCh}` : 'Open',
      sub: totReqCh > 0 ? (channelsOk ? 'all channels joined' : `${missingChannels} left to join`) : 'no channel gate',
      icon: channelsOk ? ('check' as const) : ('warn' as const),
    },
    {
      label: 'Bonus Entries',
      val: `+${totalBonus}`,
      sub: `msg +${input.bonusMessageEntries} · ch +${input.bonusChannelEntries} · inv +${input.bonusInviteEntries}`,
      icon: 'star' as const,
    },
  ];

  tiles.forEach((tile, idx) => {
    const cx1 = left + idx * (cardW + gap);
    drawRoundedRect(ctx, cx1, y1, cardW, cardH, 26);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
    ctx.fill();

    // Icon badge
    const ix = cx1 + 26;
    const iy = y1 + 45;
    drawRoundedRect(ctx, ix, iy, 64, 64, 18);
    ctx.fillStyle =
      tile.icon === 'check'
        ? 'rgba(52, 224, 161, 0.18)'
        : tile.icon === 'warn'
          ? 'rgba(225, 29, 72, 0.22)'
          : '#c81e4f';
    ctx.fill();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (tile.icon === 'check') {
      ctx.strokeStyle = '#34e0a1';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(ix + 19, iy + 33);
      ctx.lineTo(ix + 29, iy + 43);
      ctx.lineTo(ix + 46, iy + 22);
      ctx.stroke();
    } else if (tile.icon === 'warn') {
      ctx.fillStyle = '#fb7185';
      ctx.font = '700 30px Archivo, system-ui, sans-serif';
      ctx.fillText('!', ix + 32, iy + 33);
    } else if (tile.icon === 'star') {
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 28px Archivo, system-ui, sans-serif';
      ctx.fillText('★', ix + 32, iy + 33);
    } else {
      ctx.fillStyle = '#ffffff';
      drawRoundedRect(ctx, ix + 18, iy + 20, 28, 20, 6);
      ctx.fill();
    }

    const itx = cx1 + 106;
    const maxTw = cx1 + cardW - 22 - itx;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
    ctx.font = '500 20px "Public Sans", system-ui, sans-serif';
    ctx.fillText(tile.label, itx, y1 + 46);

    ctx.fillStyle = '#ffffff';
    ctx.font = '700 42px Archivo, system-ui, sans-serif';
    ctx.fillText(fitText(ctx, tile.val, maxTw), itx, y1 + 94);

    ctx.fillStyle = 'rgba(255, 255, 255, 0.52)';
    ctx.font = '500 18px "Public Sans", system-ui, sans-serif';
    ctx.fillText(fitText(ctx, tile.sub, maxTw), itx, y1 + 126);
  });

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

  const logoSize = 128;
  const logoX = (W - logoSize) / 2;
  const logoY = 132;
  const centerX = W / 2;
  const centerY = logoY + logoSize / 2;

  ctx.beginPath();
  ctx.arc(centerX, centerY, logoSize / 2 + 14, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
  ctx.fill();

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
