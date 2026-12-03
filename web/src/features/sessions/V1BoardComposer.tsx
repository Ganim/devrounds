import { useEffect, useRef, useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { useSpeech } from '../../data/resources.ts'
import { useArchitectWrites } from '../../data/work.ts'
import { useV1Toast, V1Icon } from '../../ui/v1/kit.tsx'
import { svgOf } from '../../ui/v2/svg.tsx'
import { useVoice } from './useVoice.ts'

// The Agentes side panel's composer (P5-T53, cx-env page.html `boardComposerPanel` + `submitBoardItem`): the V1
// `form#composer` aimed at the board. It lives with the sessions' composer because it dictates through useVoice.

// Kept outside the render, as cx-env keeps its draft: closing the sheet and coming back finds the text again.
let boardDraft = ''

const errorText = (e: unknown) => (e as ApiError)?.message ?? String(e)

const MIC_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>'
const STOP_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>'
const SPINNER =
  '<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.6"/></svg>'
const ATTACH_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.4 11.1-9.2 9.2a5.5 5.5 0 0 1-7.8-7.8l9.2-9.2a3.7 3.7 0 0 1 5.2 5.2l-9.2 9.2a1.8 1.8 0 0 1-2.6-2.6l8.5-8.5"/></svg>'
const SEND_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>'

type Attached = { key: number; name: string; mediaType: string; content: string; size: number; url: string | null }
let attachedSeq = 0

const readFile = (file: File) =>
  new Promise<Attached>((done, failed) => {
    const reader = new FileReader()
    reader.onload = () => {
      const data = String(reader.result)
      const mediaType = file.type || 'application/octet-stream'
      done({
        key: ++attachedSeq,
        name: file.name || 'arquivo',
        mediaType,
        content: data.slice(data.indexOf(',') + 1),
        size: file.size,
        url: mediaType.startsWith('image/') ? data : null,
      })
    }
    reader.onerror = () => failed(reader.error)
    reader.readAsDataURL(file)
  })

const fileSize = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 ** 2
      ? `${Math.round(n / 1024)} KB`
      : `${(n / 1024 ** 2).toFixed(1).replace('.', ',')} MB`

/** cx-env's composer aimed at the board (`submitBoardItem`): text, files and voice become one item. */
export function V1BoardComposer() {
  const toast = useV1Toast()
  const { add } = useArchitectWrites()
  const speech = useSpeech()
  const [text, setText] = useState(boardDraft)
  const [files, setFiles] = useState<Attached[]>([])
  const ref = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    boardDraft = text
    const el = ref.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = `${Math.min(160, el.scrollHeight)}px`
    }
  }, [text])
  const attach = async (list: File[]) => {
    try {
      const read = await Promise.all(list.map(readFile))
      setFiles((now) => [...now, ...read])
    } catch (e) {
      toast(`Anexar: ${errorText(e)}`)
    }
  }
  const voice = useVoice({
    target: 'board',
    polishReady: speech.status?.polish.ready ?? false,
    onText: (_target, dictated) =>
      setText((draft) => (draft.trim() === '' ? dictated : `${draft.replace(/\s+$/, '')}\n\n${dictated}`)),
  })
  const phase = voice.state.phase
  const recording = phase === 'recording'
  const busy = phase === 'transcribing' || phase === 'polishing'
  const submit = async () => {
    const body = text.trim()
    if ((body === '' && files.length === 0) || add.pending) return
    try {
      await add.write({
        text: body,
        images: files.map(({ name, mediaType, content }) => ({ name, mediaType, content })),
      })
      setText('')
      setFiles([])
      toast('Item no quadro.', 'ok')
      location.hash = '#architect'
    } catch (e) {
      toast(`Adicionar ao quadro: ${errorText(e)}`)
    }
  }
  return (
    <form
      className="composer"
      id="composer"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onPaste={(e) => {
        const list = e.clipboardData?.files
        if (list && list.length > 0) {
          e.preventDefault()
          void attach([...list])
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault()
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files.length === 0) return
        e.preventDefault()
        void attach([...e.dataTransfer.files])
      }}
    >
      <div className="suggest scroll" id="suggest" role="listbox" hidden />
      <div
        className={`voicebar${phase === 'error' ? ' err' : ''}${recording && voice.state.silent ? ' vsilent' : ''}`}
        id="voicebar"
        role="status"
        aria-live="polite"
        hidden={phase === 'idle'}
      >
        {recording ? (
          <div className="vrow">
            <span className="vdot" />
            <span className="vwavebox">
              <span className="vwarn">Não estou ouvindo nada — confira o microfone</span>
            </span>
            <span className="vclock">{`${Math.floor(voice.state.seconds / 60)}:${String(Math.floor(voice.state.seconds % 60)).padStart(2, '0')}`}</span>
            <button
              type="button"
              className="vicon"
              aria-label="Cancelar gravação"
              title="Cancelar gravação"
              onClick={voice.cancel}
            >
              <V1Icon name="close" />
            </button>
          </div>
        ) : busy ? (
          <div className="vstate">
            <span className="vtxt">{phase === 'transcribing' ? 'Transcrevendo o áudio…' : 'Polindo o texto…'}</span>
          </div>
        ) : phase === 'error' ? (
          <div className="vstate">
            <span className="vtxt">{voice.state.error}</span>
            {voice.state.raw ? (
              <button type="button" className="primary" onClick={voice.takeRaw}>
                Usar a transcrição crua
              </button>
            ) : null}
            {voice.canRetry ? (
              <button type="button" onClick={voice.retry}>
                Tentar de novo
              </button>
            ) : null}
            <button type="button" onClick={voice.discard}>
              Descartar
            </button>
          </div>
        ) : null}
      </div>
      <div className="attach" id="attach" hidden={files.length === 0}>
        {files.map((a) => (
          <div key={a.key} className="thumb">
            {a.url ? (
              <img src={a.url} alt="print colado" />
            ) : (
              <span className="fchip">
                <V1Icon name="file" />
                <span className="fname">{a.name}</span>
                <span className="fsize">{fileSize(a.size)}</span>
              </span>
            )}
            <button
              type="button"
              title="Remover"
              aria-label="Remover anexo"
              onClick={() => setFiles((now) => now.filter((f) => f.key !== a.key))}
            >
              <V1Icon name="close" />
            </button>
          </div>
        ))}
      </div>
      <button
        type="button"
        id="composer-attach"
        className="attachbtn"
        aria-label="Anexar arquivo"
        title="Anexar arquivo (ou cole / arraste aqui)"
        onClick={() => fileRef.current?.click()}
      >
        {svgOf(ATTACH_ICON)}
      </button>
      <input
        ref={fileRef}
        type="file"
        id="composer-file"
        multiple
        hidden
        onChange={(e) => {
          void attach([...(e.target.files ?? [])])
          e.target.value = ''
        }}
      />
      <textarea
        ref={ref}
        id="composer-text"
        className="scroll"
        rows={1}
        placeholder="Anote um bug, ideia ou print"
        autoComplete="off"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (
            e.key === 'Enter' &&
            !e.shiftKey &&
            !e.nativeEvent.isComposing &&
            matchMedia('(min-width: 900px)').matches
          ) {
            e.preventDefault()
            void submit()
          }
        }}
      />
      <button
        type="button"
        id="composer-mic"
        className={`micbtn${recording ? ' rec' : ''}${busy ? ' busy' : ''}`}
        aria-label={recording ? 'Parar gravação' : 'Gravar áudio'}
        title={recording ? 'Parar gravação' : 'Gravar áudio (toque para começar e de novo para parar)'}
        onClick={() => {
          if (recording) return voice.stop()
          const stt = speech.status?.transcribe
          if (stt && !stt.ready) {
            toast(`Ditado sem transcritor: ${stt.reason ?? 'nenhum provedor'}.`)
            return
          }
          void voice.start()
        }}
      >
        {svgOf(recording ? STOP_ICON : busy ? SPINNER : MIC_ICON)}
      </button>
      <button type="submit" id="composer-send" aria-label="Enviar" disabled={add.pending}>
        {svgOf(SEND_ICON)}
      </button>
    </form>
  )
}
