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
  input: EligibilityCardInput & { groupTitle?: string }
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
  const msgPct =
    requiredMsgs === 0 ? 100 : Math.min(100, Math.round((completedMsgs / requiredMsgs) * 100));
  const channelsOk =
    input.totalRequiredCount === 0 || input.joinedRequiredCount >= input.totalRequiredCount;
  const missingChannels = Math.max(0, input.totalRequiredCount - input.joinedRequiredCount);
  const isEligible = channelsOk && remainingMsgs === 0;
  const totalBonus =
    input.bonusChannelEntries + input.bonusMessageEntries + input.bonusInviteEntries;

  // Deep burgundy-obsidian glassmorphic background matching the Mini App
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#2a0e19');
  bg.addColorStop(0.55, '#1d0911');
  bg.addColorStop(1, '#220a14');
  drawRoundedRect(ctx, 0, 0, W, H, 40);
  ctx.fillStyle = bg;
  ctx.fill();

  // Subtle crimson ambient glow
  const glow = ctx.createRadialGradient(W * 0.22, H * 0.12, 30, W * 0.22, H * 0.12, 540);
  glow.addColorStop(0, 'rgba(208, 32, 82, 0.22)');
  glow.addColorStop(1, 'rgba(208, 32, 82, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // Inner frosted border
  drawRoundedRect(ctx, 2, 2, W - 4, H - 4, 38);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 3;
  ctx.stroke();

  // Title: "<Group> Giveaway"
  const heading = input.groupTitle
    ? `${input.groupTitle} Giveaway`
    : input.prizeLabel || 'Giveaway Eligibility';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 44px Archivo, system-ui, sans-serif';
  ctx.fillText(fitText(ctx, heading, 720), 68, 126);

  // Subtitle: "Participant · @elitemoderationbot"
  ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
  ctx.font = '500 28px "Public Sans", system-ui, sans-serif';
  const subLabel = `Participant · @elitemoderationbot`;
  ctx.fillText(fitText(ctx, subLabel, 720), 68, 174);

  // "Messages completed" label
  ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
  ctx.font = '500 26px "Public Sans", system-ui, sans-serif';
  ctx.fillText('Messages completed', 68, 286);

  // Big bold completed count
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 104px Archivo, system-ui, sans-serif';
  const bigCount = requiredMsgs > 0 && !isEligible ? `${completedMsgs}/${requiredMsgs}` : `${completedMsgs}`;
  ctx.fillText(bigCount, 68, 396);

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
  ctx.font = '600 30px "Public Sans", system-ui, sans-serif';
  ctx.fillText(fitText(ctx, statusText, 720), 68, 466);

  // Footer bonus breakdown line
  ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
  ctx.font = '500 24px "Public Sans", system-ui, sans-serif';
  const bonusLine = `Bonus entries: +${totalBonus}  (Messages +${input.bonusMessageEntries} · Channels +${input.bonusChannelEntries} · Invites +${input.bonusInviteEntries})`;
  ctx.fillText(fitText(ctx, bonusLine, 760), 68, 558);

  // Right Circular Percentage Progress Ring
  const cx = 1018;
  const cy = 320;
  const radius = 166;
  const strokeW = 30;

  // Ring track
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = strokeW;
  ctx.stroke();

  // Progress arc
  const ringPct = channelsOk ? msgPct : Math.min(msgPct, 99);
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

  // Center percentage text
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 84px Archivo, system-ui, sans-serif';
  ctx.fillText(`${msgPct}%`, cx, cy - 12);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
  ctx.font = '500 26px "Public Sans", system-ui, sans-serif';
  ctx.fillText(isEligible ? 'Eligible' : `${remainingMsgs} left`, cx, cy + 52);

  return canvas.toDataURL('image/png');
}
