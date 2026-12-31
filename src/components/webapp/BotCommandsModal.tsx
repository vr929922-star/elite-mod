import { MessageSquare, Terminal, X } from 'lucide-react';
import { BOT_COMMANDS } from '../../data/botCommands';

interface BotCommandsModalProps {
  onClose: () => void;
  onOpenBotSimulator: () => void;
}

export default function BotCommandsModal({
  onClose,
  onOpenBotSimulator,
}: BotCommandsModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-md p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-t-3xl sm:rounded-3xl glass-card p-5 sm:p-6 max-h-[88vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 pb-4 border-b border-white/10">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-300/25 flex items-center justify-center shrink-0">
              <Terminal className="w-4 h-4 text-rose-200" />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-bold text-white truncate">Bot commands</h2>
              <p className="text-xs text-white/55 truncate">
                Group, private DM & owner commands
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close bot commands"
            className="w-10 h-10 rounded-xl bg-white/10 hover:bg-white/16 border border-white/15 text-white/80 flex items-center justify-center cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="mt-4 overflow-y-auto space-y-2 pr-1">
          {BOT_COMMANDS.map((cmd) => (
            <div
              key={cmd.command}
              className="glass-row rounded-2xl px-4 py-3 flex items-start justify-between gap-3"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-mono font-semibold text-rose-200 truncate">
                  {cmd.usage}
                </p>
                <p className="text-xs text-white/65 leading-relaxed">{cmd.description}</p>
              </div>
              {cmd.adminOnly && (
                <span className="text-[10.5px] font-medium text-white/50 whitespace-nowrap shrink-0 pt-0.5">
                  Admin
                </span>
              )}
            </div>
          ))}
        </div>

        <div className="pt-4 mt-4 border-t border-white/10">
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenBotSimulator();
            }}
            className="w-full h-11 rounded-2xl btn-crimson text-xs font-semibold text-white flex items-center justify-center gap-2 cursor-pointer"
          >
            <MessageSquare className="w-4 h-4" />
            Open Bot Chat Simulator
          </button>
        </div>
      </div>
    </div>
  );
}
