import { forwardRef, memo, useEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import type { Poll } from '../api/models';
import { useMotionSettings } from '../core/motion/use-motion-settings';
import { motionTokens } from '../core/motion/motion-tokens';
import { Avatar } from './Avatar';
import { AnimatedCount } from './AnimatedCount';
import { MaterialIcon } from './MaterialIcon';

interface PollCardProps {
  poll: Poll;
  viewerId?: string | null;
  onVote?: (pollId: string, optionId: string) => void;
  onCancelVote?: (pollId: string) => void;
  onLike?: (pollId: string, viewerHasLiked: boolean) => void;
  onDelete?: (pollId: string) => void;
  onOpenComments?: (poll: Poll) => void;
  isVoting?: boolean;
  pendingOptionId?: string | null;
  isLiking?: boolean;
  listItemId?: string;
  className?: string;
  style?: CSSProperties;
  'data-entry-motion'?: 'active' | 'idle';
}

export const PollCard = memo(forwardRef<HTMLElement, PollCardProps>(function PollCard({ poll, viewerId, onVote, onCancelVote, onLike, onDelete, onOpenComments, isVoting = false, pendingOptionId = null, isLiking = false, listItemId, className, style, 'data-entry-motion': entryMotionState }, ref) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [justVoted, setJustVoted] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const { reactionsMotion, reduceMotion } = useMotionSettings();
  const reactionsEnabled = reactionsMotion && !reduceMotion;
  const likeAnimation = useRef<Animation | null>(null);
  const previousVoteRef = useRef<string | null>(poll.viewerVoteOptionId);
  const authorName = poll.author.displayName || poll.author.username;
  const isClosed = Boolean(poll.endsAt && new Date(poll.endsAt).getTime() <= Date.now());
  const hasVoted = Boolean(poll.viewerVoteOptionId);
  const canCancelVote = hasVoted && poll.allowVoteCancellation && !isClosed && Boolean(onCancelVote);
  const canDeletePoll = viewerId === poll.author.id && Boolean(onDelete);
  const hasMenuActions = canDeletePoll || canCancelVote;
  const voteHelp = viewerId ? 'Voting is not available for this poll.' : 'Sign in to vote on this poll.';
  const likeHelp = viewerId ? 'Liking is not available for this poll.' : 'Sign in to like this poll.';
  const createdLabel = formatPollDate(poll.createdAt);

  useEffect(() => {
    if (!menuOpen || !hasMenuActions) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [hasMenuActions, menuOpen]);
  useEffect(() => {
    if (!reactionsEnabled) {
      likeAnimation.current?.cancel();
      likeAnimation.current = null;
    }
    return () => {
      likeAnimation.current?.cancel();
      likeAnimation.current = null;
    };
  }, [reactionsEnabled]);

  useEffect(() => {
    const previousVote = previousVoteRef.current;
    const currentVote = poll.viewerVoteOptionId;
    previousVoteRef.current = currentVote;

    if (!currentVote || previousVote === currentVote || reduceMotion) {
      return undefined;
    }

    setJustVoted(true);
    const timer = window.setTimeout(() => {
      setJustVoted(false);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [poll.viewerVoteOptionId, reduceMotion]);

  function handleLike(event: MouseEvent<HTMLButtonElement>) {
    if (reactionsEnabled && typeof event.currentTarget.animate === 'function') {
      likeAnimation.current?.cancel();
      likeAnimation.current = event.currentTarget.animate(
        [{ transform: 'scale(1)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }],
        { duration: motionTokens.reactionDurationMs, easing: 'ease-out' },
      );
    }
    onLike?.(poll.id, poll.viewerHasLiked);
  }

  return (
    <article ref={ref} className={`poll-card${reactionsEnabled ? ' poll-card--reactions' : ''}${justVoted ? ' poll-card--just-voted' : ''}${className ? ` ${className}` : ''}`} style={style} data-entry-motion={entryMotionState} data-list-item-id={listItemId ?? poll.id} tabIndex={-1} aria-labelledby={`poll-${poll.id}-question`}>
      <header className="poll-card-header poll-card__meta">
        <Avatar name={authorName} src={poll.author.avatarUrl} />
        <div className="poll-author-meta">
          <p>{viewerId === poll.author.id ? 'You' : authorName} <span className="poll-author-handle" data-handle={`@${poll.author.username}`} /><time className="poll-card-time" dateTime={poll.createdAt}> · {createdLabel}</time></p>
        </div>
        {hasMenuActions ? <div className="poll-menu" ref={menuRef}>
          <button ref={menuTriggerRef} className="poll-menu-button" type="button" aria-label="More poll actions" aria-expanded={menuOpen} aria-controls={`poll-${poll.id}-menu`} onClick={() => setMenuOpen((open) => !open)}><MaterialIcon name="more" /></button>
          {menuOpen ? <div className="poll-menu-dropdown" id={`poll-${poll.id}-menu`} role="menu">
            {canCancelVote ? <button className="poll-cancel-action" type="button" role="menuitem" onClick={() => { setMenuOpen(false); onCancelVote?.(poll.id); }}><MaterialIcon className="poll-action-icon" name="undo" /> Cancel vote</button> : null}
            {canDeletePoll ? <button className="poll-delete-action" type="button" role="menuitem" onClick={() => { setMenuOpen(false); if (window.confirm('Delete this poll?')) onDelete?.(poll.id); }}><MaterialIcon className="poll-action-icon" name="delete_outline" /> Delete poll</button> : null}
          </div> : null}
        </div> : null}
      </header>
      <h2 className="poll-card__question" id={`poll-${poll.id}-question`}><Link to={`/polls/${poll.id}`}>{poll.question}</Link></h2>
      {poll.imageUrl ? <PollMedia key={poll.imageUrl} src={poll.imageUrl} /> : null}
      <section aria-label="Vote on this poll">
        <fieldset className="poll-options poll-card__options" aria-busy={isVoting}>
          <legend>Choose an option</legend>
          <span className={`poll-options__pending${isVoting ? ' poll-options__pending--active' : ''}`} role={isVoting ? 'status' : undefined} aria-label={isVoting ? 'Submitting vote' : undefined} aria-hidden={!isVoting}>{isVoting ? 'Submitting vote…' : ''}</span>
          {poll.options.map((option) => (
            (() => {
              const percentage = poll.votesCount ? Math.min(100, Math.round((option.votesCount / poll.votesCount) * 100)) : 0;
              const canVote = Boolean(onVote) && !hasVoted && !isClosed && !isVoting;
              const isPendingOption = isVoting && (pendingOptionId ? pendingOptionId === option.id : poll.viewerVoteOptionId === option.id);
              const describedBy = !onVote ? `poll-${poll.id}-vote-help` : isClosed ? `poll-${poll.id}-closed-help` : undefined;
              return <button className={`poll-option${poll.viewerVoteOptionId === option.id ? ' is-selected' : ''}${hasVoted ? ' is-results' : ''}${isPendingOption ? ' is-pending' : ''}`} key={option.id} type="button" disabled={!canVote} onClick={() => onVote?.(poll.id, option.id)} aria-label={`${option.text} (${formatVotes(option.votesCount)})`} aria-describedby={describedBy}>
                <span className="poll-option-label poll-option__content">{option.text}</span>
                <span className="poll-option-votes"><AnimatedCount value={option.votesCount} enabled={reactionsEnabled} formatValue={(count) => formatVotes(count, true)} /></span>
                <span className="poll-option-percent"><AnimatedCount value={percentage} enabled={reactionsEnabled} formatValue={(count) => `${count}%`} /></span>
                <span className="poll-result-bar" role="progressbar" aria-label={option.text} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage} aria-valuetext={`${percentage}%`}><span className={reactionsEnabled ? 'poll-result-bar__fill poll-result-bar__fill--animated' : 'poll-result-bar__fill'} style={{ width: `${percentage}%` }} /></span>
                <span className="poll-option-loading" aria-hidden="true">{isPendingOption ? '…' : ''}</span>
              </button>;
            })()
          ))}
        </fieldset>
        {!onVote ? <p className="poll-card__help" id={`poll-${poll.id}-vote-help`}>{voteHelp}</p> : null}
        {isClosed ? <p className="poll-card__help" id={`poll-${poll.id}-closed-help`}>This poll is closed.</p> : null}
      </section>
      <footer className="poll-actions poll-card__actions">
        <button className={`poll-action-button${poll.viewerHasLiked ? ' is-liked' : ''}`} type="button" disabled={!onLike || isLiking} onClick={handleLike} aria-label={`Like (${formatFullCount(poll.likesCount)})`} aria-pressed={poll.viewerHasLiked} aria-busy={isLiking || undefined} aria-describedby={onLike ? undefined : `poll-${poll.id}-like-help`}>
          <MaterialIcon className="poll-action-icon" name={poll.viewerHasLiked ? 'favorite' : 'favorite_border'} /><span className="poll-action-label">Like</span> <span className="poll-action-count"><AnimatedCount value={poll.likesCount} enabled={reactionsEnabled} formatValue={formatCompactCount} /></span>{isLiking ? <span className="sr-only" role="status" aria-label="Updating like">Updating like…</span> : null}
        </button>
        {!onLike ? <p className="poll-card__help" id={`poll-${poll.id}-like-help`}>{likeHelp}</p> : null}
        <button className="poll-action-button" type="button" disabled={!onOpenComments} onClick={() => onOpenComments?.(poll)} aria-label={`Comments (${formatFullCount(poll.commentsCount)})`} aria-describedby={onOpenComments ? undefined : `poll-${poll.id}-comments-help`}>
          <MaterialIcon className="poll-action-icon" name="mode_comment_outlined" /><span className="poll-action-label">Comments</span> <span className="poll-action-count">{formatCompactCount(poll.commentsCount)}</span>
        </button>
        {!onOpenComments ? <p className="poll-card__help" id={`poll-${poll.id}-comments-help`}>Comments are not available yet.</p> : null}
      </footer>
    </article>
  );
}));

function PollMedia({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  return (
    <div className="poll-card__media">
      {failed ? (
        <div className="poll-card__media-fallback">
          <span>Image unavailable</span>
          <button type="button" onClick={() => { setFailed(false); setAttempt((value) => value + 1); }} aria-label="Retry image">Retry</button>
        </div>
      ) : (
        <img key={attempt} className="poll-card__image" src={src} alt="" onError={() => setFailed(true)} />
      )}
    </div>
  );
}

const compactCountFormatter = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function formatFullCount(count: number) {
  return count.toLocaleString('en-US');
}

function formatCompactCount(count: number) {
  return count >= 1000 ? compactCountFormatter.format(count) : String(count);
}

function formatVotes(count: number, compact = false) {
  const formattedCount = compact ? formatCompactCount(count) : formatFullCount(count);
  return `${formattedCount} ${count === 1 ? 'vote' : 'votes'}`;
}

function formatPollDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((dateStart - todayStart) / 86_400_000);
  return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(dayDiff, 'day');
}
