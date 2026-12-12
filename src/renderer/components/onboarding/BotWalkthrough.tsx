import { useRef, useState, type CSSProperties } from 'react'
import demo from '../../assets/onboarding/mira.webm'
import { ArrowShrink, Mail, Maximize, MessageSquarePlus, Pause, Pencil, Play, RotateCcw, Send, Settings, ShieldCheck } from '../../lib/icons'
import { useMotionScale } from '../../lib/motion'

// Highlight each step as it starts. Seeking lands on the completed example, after the typing.
const chapters = [
  { start: 0, still: 2.5, icon: MessageSquarePlus, title: 'Create a bot', detail: 'After setup, open Chats, choose New bot and pick a look.' },
  { start: 4.5, still: 7, icon: Pencil, title: 'Give Mira a role', detail: 'Tell Mira to draft a follow-up email from your notes and flag open questions.' },
  { start: 10, still: 10.5, icon: Settings, title: 'Choose an AI', detail: 'Talk is for chatting. Work is for tasks. You can use the same AI for both.' },
  { start: 12.5, still: 13, icon: ShieldCheck, title: 'Review access', detail: 'If asked, check which files and sites Mira can use. Then choose Create bot.' },
  { start: 15, still: 18, icon: Send, title: 'Send the notes', detail: 'Paste your notes into the chat. Mira remembers what to do with them.' },
  { start: 21, still: 22, icon: Mail, title: 'Check the draft', detail: 'Compare the email with your notes. The 10% travel cut is still a proposal.' }
]

const clock = (seconds: number) => `0:${String(Math.floor(seconds)).padStart(2, '0')}`

/** Keep the words shown in mira.webm available without playback. */
function Transcript() {
  return (
    <section id="onb-transcript" className="onb-transcript" aria-label="Demo transcript" tabIndex={0}>
      <h3>Mira’s role</h3>
      <p>Turn meeting notes into a short follow-up email. Include names and deadlines. Flag anything we haven’t agreed on.</p>
      <h3>Mira</h3>
      <p>Hi, I’m Mira. Send me your meeting notes and I’ll draft the follow-up.</p>
      <h3>Your message</h3>
      <p>Please draft the email. Sam to book the room by Thursday. Ravi to propose a 10% travel cut on Friday. No vote yet.</p>
      <h3>Mira’s draft</h3>
      <p><strong>Subject: Follow-up from today’s meeting</strong></p>
      <p>Hi team,</p>
      <p>Sam will book the room by Thursday. On Friday, Ravi will present a proposal to cut travel costs by 10%. We haven’t approved the cut yet.</p>
      <p>Thanks,<br />Alex</p>
    </section>
  )
}

/** A silent, local recording of New bot and Chats. No account or bot is needed to watch. */
export function BotWalkthrough() {
  const frame = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [reading, setReading] = useState(false)
  const [failed, setFailed] = useState(false)
  const motion = useMotionScale()
  const current = chapters.reduce((active, chapter) => time >= chapter.start ? chapter : active)
  const replay = duration > 0 && time >= duration
  const Action = playing ? Pause : replay ? RotateCcw : Play

  function show(seconds: number) {
    const player = video.current
    if (!player) return
    setReading(false)
    player.pause()
    player.currentTime = seconds
    setTime(seconds)
  }

  return (
    <section className="onb-demo" aria-label="Bot example">
      <div className="onb-guide">
        <h2 className="onb-title" tabIndex={-1}>Meet Mira</h2>
        <p className="onb-lead">Mira is a bot—an AI assistant with a job you choose. Watch her turn meeting notes into an email.</p>
        <div className="onb-chapters" role="group" aria-label="Jump to a step">
          {chapters.map((chapter) => (
            <button
              key={chapter.title}
              type="button"
              aria-label={chapter.title}
              aria-describedby={`onb-detail-${chapter.start}`}
              aria-current={current === chapter ? 'step' : undefined}
              disabled={failed}
              onClick={() => show(chapter.still)}
            >
              <chapter.icon size={17} />
              <span>{chapter.title}<span id={`onb-detail-${chapter.start}`}>{chapter.detail}</span></span>
            </button>
          ))}
        </div>
        {!failed && <p className="onb-caption" aria-hidden="true">{current.detail}</p>}
      </div>
      {failed ? (
        <div>
          <p className="onb-lead" role="status">The video couldn’t play. Here’s the transcript.</p>
          <Transcript />
        </div>
      ) : (
        <div className="onb-player" ref={frame}>
          <video
            ref={video}
            hidden={reading}
            src={demo}
            aria-label="Creating Mira and asking her to draft a meeting follow-up"
            autoPlay={motion > 0}
            muted
            playsInline
            onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
            onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
            onPlay={() => { setReading(false); setPlaying(true) }}
            onPause={() => setPlaying(false)}
            onError={() => setFailed(true)}
          />
          <div className="onb-playback">
            <button
              type="button"
              aria-label={playing ? 'Pause demo' : replay ? 'Replay demo' : 'Play demo'}
              onClick={() => {
                const player = video.current
                if (player?.paused) void player.play().catch(() => setPlaying(false))
                else player?.pause()
              }}
            >
              <Action size={17} />
            </button>
            <input
              className="acrylic-intensity-dial"
              type="range"
              aria-label="Demo position"
              min={0}
              max={duration}
              step={0.1}
              value={time}
              aria-valuetext={clock(time)}
              style={{ '--fill': `${duration ? time / duration * 100 : 0}%` } as CSSProperties}
              onChange={(event) => show(event.target.valueAsNumber)}
            />
            <span>{clock(time)} / {clock(duration)}</span>
            <button
              type="button"
              className="onb-read"
              aria-expanded={reading}
              aria-controls={reading ? 'onb-transcript' : undefined}
              onClick={() => {
                video.current?.pause()
                setReading(!reading)
              }}
            >
              Transcript
            </button>
            <button type="button" aria-label="Toggle full screen" onClick={() => {
              if (document.fullscreenElement) void document.exitFullscreen()
              else void frame.current?.requestFullscreen()
            }}>
              <Maximize className="onb-expand" size={16} />
              <ArrowShrink className="onb-shrink" size={16} />
            </button>
          </div>
          {reading && <Transcript />}
        </div>
      )}
    </section>
  )
}
