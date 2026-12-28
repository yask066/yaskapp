import { useEffect, useRef, useState, type CSSProperties } from 'react';

interface DemoPollOption {
  id: string;
  label: string;
  baseVotes: number;
}

interface DemoPoll {
  id: string;
  author: string;
  handle: string;
  initials: string;
  avatarTone: 'indigo' | 'orange' | 'cobalt';
  time: string;
  question: string;
  likes: number;
  comments: number;
  accentOrange?: boolean;
  options: DemoPollOption[];
}

const DEMO_POLLS: DemoPoll[] = [
  {
    id: 'theme-choice',
    author: 'Anna Sokolova',
    handle: '@anna_ui',
    initials: 'AS',
    avatarTone: 'indigo',
    time: '12m ago',
    question: 'Which interface theme feels best for late-evening browsing?',
    likes: 184,
    comments: 42,
    options: [
      { id: 'night-glow', label: 'Night Glow · deep atmospheric dark', baseVotes: 642 },
      { id: 'depth-light', label: 'Depth · crisp tactile light', baseVotes: 289 },
      { id: 'auto-system', label: 'Match my system automatically', baseVotes: 194 },
    ],
  },
  {
    id: 'weekend-recharge',
    author: 'Daniel Brooks',
    handle: '@dbrooks',
    initials: 'DB',
    avatarTone: 'orange',
    time: '42m ago',
    question: 'Best way to recharge on a three-day weekend?',
    likes: 231,
    comments: 59,
    accentOrange: true,
    options: [
      { id: 'road-trip', label: 'Mountains or coastal road trip', baseVotes: 518 },
      { id: 'city-coffee', label: 'Specialty coffee & city wandering', baseVotes: 344 },
      { id: 'cinema', label: 'Unplugged cinema marathon at home', baseVotes: 261 },
    ],
  },
  {
    id: 'day-one-app',
    author: 'Kira Lin',
    handle: '@kira_dev',
    initials: 'KL',
    avatarTone: 'cobalt',
    time: '2h ago',
    question: 'What wins you over in a new social app on day one?',
    likes: 312,
    comments: 74,
    options: [
      { id: 'motion', label: 'Fluid craft & responsive motion', baseVotes: 731 },
      { id: 'speed', label: 'Zero friction from tap one', baseVotes: 492 },
      { id: 'community', label: 'Vibrant live polls & replies', baseVotes: 318 },
    ],
  },
];

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

let introAlreadyPlayed = false;
let persistedSlideIndex = 0;
let persistedVotes: Record<string, string | null> = {
  'theme-choice': null,
  'weekend-recharge': 'road-trip',
  'day-one-app': null,
};

/** @internal Exposed for AuthPage & tests so route switches between /, /login, and /register do not replay entrance bounce. */
// eslint-disable-next-line react-refresh/only-export-components
export function hasKeynoteIntroPlayed(): boolean {
  return introAlreadyPlayed;
}

/** @internal Exposed for unit tests to isolate per-test state. */
// eslint-disable-next-line react-refresh/only-export-components
export function resetKeynoteStageState(): void {
  introAlreadyPlayed = false;
  persistedSlideIndex = 0;
  persistedVotes = {
    'theme-choice': null,
    'weekend-recharge': 'road-trip',
    'day-one-app': null,
  };
}

export function KeynoteStage() {
  const stageRef = useRef<HTMLDivElement>(null);
  const rigRef = useRef<HTMLDivElement>(null);
  const sheenRef = useRef<HTMLDivElement>(null);

  const [skipIntro] = useState(() => introAlreadyPlayed);
  const [slideIndex, setSlideIndex] = useState(() => persistedSlideIndex);
  const [votes, setVotes] = useState<Record<string, string | null>>(() => ({ ...persistedVotes }));
  const [justVotedPollId, setJustVotedPollId] = useState<string | null>(null);

  useEffect(() => {
    introAlreadyPlayed = true;
  }, []);

  const activePoll = DEMO_POLLS[slideIndex];
  const chosenOptionId = votes[activePoll.id] ?? null;
  const hasVoted = chosenOptionId !== null;

  const optionCounts = activePoll.options.map((option) => option.baseVotes + (chosenOptionId === option.id ? 1 : 0));
  const totalVotes = optionCounts.reduce((sum, count) => sum + count, 0);
  const optionPercents = optionCounts.map((count) => Math.round((count / totalVotes) * 100));

  useEffect(() => {
    const stageEl = stageRef.current;
    const rigEl = rigRef.current;
    const sheenEl = sheenRef.current;
    if (!stageEl || !rigEl || prefersReducedMotion()) {
      return undefined;
    }

    const restRX = 2;
    const restRY = -5;
    let targetRX = restRX;
    let targetRY = restRY;
    let currentRX = restRX;
    let currentRY = restRY;
    let glareX = 30;
    let glareY = 20;
    let frameId: number | null = null;

    const tick = () => {
      currentRX += (targetRX - currentRX) * 0.09;
      currentRY += (targetRY - currentRY) * 0.09;
      rigEl.style.transform = `rotateX(${currentRX.toFixed(2)}deg) rotateY(${currentRY.toFixed(2)}deg)`;
      if (sheenEl) {
        sheenEl.style.setProperty('--gx', `${glareX}%`);
        sheenEl.style.setProperty('--gy', `${glareY}%`);
      }

      const settled =
        Math.abs(targetRX - currentRX) < 0.03 &&
        Math.abs(targetRY - currentRY) < 0.03;

      if (settled) {
        frameId = null;
        return;
      }
      frameId = window.requestAnimationFrame(tick);
    };

    const ensureRunning = () => {
      if (frameId === null) {
        frameId = window.requestAnimationFrame(tick);
      }
    };

    const handlePointerMove = (event: PointerEvent) => {
      const rect = stageEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
      targetRY = Math.max(-13, Math.min(13, nx * 12));
      targetRX = Math.max(-10, Math.min(10, -ny * 9));
      glareX = Math.round(((nx + 1) / 2) * 100);
      glareY = Math.round(((ny + 1) / 2) * 100);
      ensureRunning();
    };

    const handlePointerLeave = () => {
      targetRX = restRX;
      targetRY = restRY;
      glareX = 30;
      glareY = 20;
      ensureRunning();
    };

    rigEl.style.transform = `rotateX(${restRX}deg) rotateY(${restRY}deg)`;
    stageEl.addEventListener('pointermove', handlePointerMove);
    stageEl.addEventListener('pointerleave', handlePointerLeave);

    return () => {
      stageEl.removeEventListener('pointermove', handlePointerMove);
      stageEl.removeEventListener('pointerleave', handlePointerLeave);
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, []);

  function handleSelectOption(pollId: string, optionId: string) {
    setVotes((current) => {
      const nextValue = current[pollId] === optionId ? null : optionId;
      const updated = { ...current, [pollId]: nextValue };
      persistedVotes = updated;
      setJustVotedPollId(nextValue ? pollId : null);
      return updated;
    });
  }

  function handleSelectSlide(nextIndex: number) {
    setJustVotedPollId(null);
    persistedSlideIndex = nextIndex;
    setSlideIndex(nextIndex);
  }

  return (
    <section
      className={`keynote-stage${skipIntro ? ' keynote-stage--settled' : ''}`}
      aria-label="Yask live poll preview"
    >
      <div className="keynote-hero">
        <div className="keynote-badge keynote-reveal" style={{ '--reveal-delay': '40ms' } as CSSProperties}>
          <span className="keynote-badge__dot" aria-hidden="true" />
          <span>The poll-first social network</span>
        </div>

        <h1 className="keynote-headline">
          <span className="keynote-mask-line">
            <span style={{ '--reveal-delay': '110ms' } as CSSProperties}>Ask the world.</span>
          </span>
          <br />
          <span className="keynote-mask-line">
            <span className="keynote-gradient-text" style={{ '--reveal-delay': '210ms' } as CSSProperties}>
              Watch it decide.
            </span>
          </span>
        </h1>

        <p className="keynote-subtitle keynote-reveal" style={{ '--reveal-delay': '290ms' } as CSSProperties}>
          Launch questions in seconds, vote in one tap, and follow live community consensus in real time.
        </p>
      </div>

      <div
        className="keynote-stage-3d keynote-reveal"
        style={{ '--reveal-delay': '350ms' } as CSSProperties}
        ref={stageRef}
      >
        <div className="keynote-phone-rig" ref={rigRef}>
          {/* Orbiting Z-depth satellite chips */}
          <div className="keynote-satellite keynote-satellite--votes" aria-hidden="true">
            <span className="keynote-live-dot" />
            <span className="keynote-satellite__text">+124 votes · just now</span>
          </div>

          <div className="keynote-satellite keynote-satellite--trend" aria-hidden="true">
            <span className="keynote-satellite__flame">🔥 #1 Trending today</span>
          </div>

          <div className="keynote-satellite keynote-satellite--reply" aria-hidden="true">
            <span className="keynote-satellite__avatar">MK</span>
            <span className="keynote-satellite__meta">
              <strong>Maria K.</strong>
              <span>“Night Glow wins easily!”</span>
            </span>
          </div>

          {/* 3D Phone Hardware Frame */}
          <div className="keynote-phone-chassis">
            <div className="keynote-phone-sheen" ref={sheenRef} aria-hidden="true" />
            <div className="keynote-phone-screen">
              <div className="keynote-dynamic-island" aria-hidden="true">
                <span className="keynote-dynamic-island__lens" />
                <span className="keynote-dynamic-island__pulse" />
              </div>

              <div className="keynote-story-bars" role="tablist" aria-label="Sample polls">
                {DEMO_POLLS.map((poll, index) => (
                  <button
                    key={poll.id}
                    type="button"
                    role="tab"
                    aria-selected={index === slideIndex}
                    aria-label={`Show sample poll ${index + 1} of ${DEMO_POLLS.length}`}
                    className={`keynote-story-bar${index === slideIndex ? ' is-active' : ''}`}
                    onClick={() => handleSelectSlide(index)}
                  />
                ))}
              </div>

              <div className="keynote-phone-header">
                <span className="keynote-phone-brand">
                  <img src="/branding/yaskapp_logo.png" alt="" />
                </span>
                <span className="keynote-phone-live-pill">LIVE FEED</span>
              </div>

              <div
                key={activePoll.id}
                className={`keynote-demo-poll keynote-slide-in${justVotedPollId === activePoll.id ? ' keynote-demo-poll--just-voted' : ''}`}
              >
                <div className="keynote-demo-poll__body">
                  <div className="keynote-demo-poll__head">
                    <div className="keynote-demo-poll__author">
                      <span
                        className={`keynote-demo-avatar keynote-demo-avatar--${activePoll.avatarTone}`}
                        aria-hidden="true"
                      >
                        {activePoll.initials}
                      </span>
                      <div className="keynote-demo-poll__identity">
                        <strong>{activePoll.author}</strong>
                        <span>
                          {activePoll.handle} · {activePoll.time}
                        </span>
                      </div>
                    </div>
                    <span className={`keynote-demo-count${hasVoted ? ' is-voted' : ''}`}>
                      {hasVoted ? '✓ Vote recorded' : `${totalVotes.toLocaleString()} votes`}
                    </span>
                  </div>

                  <p className="keynote-demo-poll__question">{activePoll.question}</p>

                  <div className="keynote-demo-options" role="group" aria-label={activePoll.question}>
                    {activePoll.options.map((option, index) => {
                      const isChosen = chosenOptionId === option.id;
                      const percent = optionPercents[index];
                      const chosenToneClass = isChosen
                        ? activePoll.accentOrange
                          ? ' is-chosen is-chosen--orange'
                          : ' is-chosen'
                        : '';
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={isChosen}
                          className={`keynote-demo-option${chosenToneClass}${hasVoted ? ' has-results' : ''}`}
                          onClick={() => handleSelectOption(activePoll.id, option.id)}
                        >
                          <span className="keynote-demo-option__row">
                            <span className="keynote-demo-option__label">{option.label}</span>
                            <span className="keynote-demo-option__pct">{hasVoted ? `${percent}%` : ''}</span>
                          </span>
                          <span className="keynote-demo-bar-track" aria-hidden="true">
                            <span
                              className="keynote-demo-bar-fill"
                              style={{
                                width: hasVoted ? `${percent}%` : '0%',
                                opacity: hasVoted ? (isChosen ? 1 : 0.45) : 0,
                              }}
                            />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="keynote-demo-poll__foot">
                  <span>{hasVoted ? `${totalVotes.toLocaleString()} votes` : 'Try tapping an option'}</span>
                  <span className="keynote-demo-poll__stats" aria-hidden="true">
                    <span>♥ {activePoll.likes}</span>
                    <span>💬 {activePoll.comments}</span>
                  </span>
                </div>
              </div>

              <button
                type="button"
                className="keynote-next-poll-btn"
                onClick={() => handleSelectSlide((slideIndex + 1) % DEMO_POLLS.length)}
              >
                <span>
                  Next live poll ({slideIndex + 1}/{DEMO_POLLS.length})
                </span>
                <span aria-hidden="true">→</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
