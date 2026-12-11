import React, { useEffect, useState } from 'react'
import PropTypes from 'prop-types'

import Meta from '@components/Meta'
import { createWithdrawal } from '@features/enquiries/enquiryService'
import { buildAdminUrl } from '@utils/adminUrl'
import { env } from '../config/env'
import { isHeading } from '@components/LegalPage'
import { BrandLogo, PlatformLegalLinks } from './PlatformLanding'

// Las páginas legales de Henkart como proveedor, en su dominio raíz. Las de cada tienda son
// otras (LegalPage, Arrepentimiento). Fuera de la landing no hay router ni tema de MUI: es
// HTML con las clases de PlatformLanding.css.

const DOCUMENTS = {
  '/condiciones': { doc: 'terms', title: 'Condiciones de Henkart' },
  '/privacidad': { doc: 'privacy', title: 'Política de privacidad de Henkart' },
}

// La norma fija los nombres «Botón de arrepentimiento» y «Botón de baja de servicio», y prohíbe
// pedir cuenta u otros trámites (Disposición 954/2025): no agregar campos obligatorios.
const FORMS = {
  '/arrepentimiento': {
    kind: 'arrepentimiento',
    title: 'Botón de arrepentimiento',
    intro: (
      <>
        <p>
          Tenés 10 días corridos desde que contrataste tu plan para arrepentirte. Te devolvemos lo
          que pagaste, sin gastos y sin que tengas que explicar por qué.
        </p>
        <p>
          Si compraste un producto en una tienda, el pedido se hace en esa tienda: buscá «Botón de
          arrepentimiento» al pie.
        </p>
      </>
    ),
    store: 'Dirección de tu tienda',
    reason: 'Motivo (opcional)',
    submit: 'Enviar el pedido',
    done: 'Te vamos a escribir para cancelar tu plan y devolverte lo que pagaste.',
  },
  '/baja': {
    kind: 'baja',
    title: 'Botón de baja de servicio',
    intro: (
      <p>
        Podés dar de baja tu plan cuando quieras y sin costo. Si preferís hacerlo en el momento,{' '}
        <a href={buildAdminUrl('/admin/mi-suscripcion') || undefined}>cancelalo desde tu panel</a>.
      </p>
    ),
    store: 'Dirección de tu tienda',
    reason: 'Motivo (opcional)',
    submit: 'Pedir la baja',
    done: 'Vamos a cancelar tu plan y te avisamos por correo.',
  },
  '/denunciar': {
    kind: 'denuncia',
    title: 'Denunciar una tienda',
    intro: (
      <>
        <p>
          Si una tienda vende algo ilegal o falsificado, usa contenido tuyo sin permiso o engaña a
          sus clientes, contanos. Le avisamos a la tienda que la denunciaron y por qué motivo, pero
          no le decimos quién fue, salvo que una autoridad nos obligue.
        </p>
        <p>
          Henkart provee el sistema, pero no vende los productos. Si tuviste un problema con una
          compra, escribile primero a la tienda.
        </p>
      </>
    ),
    store: 'Dirección de la tienda',
    // Las claves son las de REPORT_TOPICS en enqCtrl.js (backend).
    topics: {
      ilegal: 'Vende algo ilegal o prohibido',
      falsificado: 'Vende productos falsificados',
      contenido: 'Usa contenido mío sin permiso',
      engano: 'Engaña a sus clientes',
      otro: 'Otro motivo',
    },
    reason: 'Qué pasó',
    reasonRequired: true,
    submit: 'Enviar la denuncia',
    done: 'La vamos a revisar. Si necesitamos algo más, te escribimos.',
  },
}

const Document = ({ doc }) => {
  const [text, setText] = useState(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true

    setFailed(false)

    fetch(`${env.apiBaseUrl}/tenants/platform-legal?doc=${doc}`, { credentials: 'omit' })
      .then(response => (response.ok ? response.json() : Promise.reject(new Error())))
      .then(body => active && setText(body?.data?.text || ''))
      .catch(() => active && setFailed(true))

    return () => {
      active = false
    }
  }, [doc, attempt])

  if (failed) {
    return (
      <div role="alert">
        <p>No pudimos cargar este texto.</p>
        <button
          type="button"
          className="hk-button hk-button-ghost-dark"
          onClick={() => setAttempt(n => n + 1)}
        >
          Reintentar
        </button>
      </div>
    )
  }

  if (text === null) return <p role="status">Cargando...</p>
  if (!text) return <p>Todavía no publicamos este texto.</p>

  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map((line, index) =>
      isHeading(line) ? <h2 key={index}>{line}</h2> : <p key={index}>{line}</p>,
    )
}

Document.propTypes = { doc: PropTypes.string.isRequired }

const RequestForm = ({ form }) => {
  const [code, setCode] = useState('')
  const [repeated, setRepeated] = useState(false)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)

  const handleSubmit = async event => {
    event.preventDefault()
    setSending(true)
    setError('')

    const values = Object.fromEntries(new FormData(event.currentTarget))
    const response = await createWithdrawal({ ...values, kind: form.kind })

    setSending(false)

    if (response?.success && response.data?.code) {
      setRepeated(Boolean(response.data.repeated))
      setCode(response.data.code)
    } else setError(response?.message || 'No pudimos enviarlo. Probá de nuevo.')
  }

  if (code) {
    return (
      <div role="status">
        <p>{repeated ? 'Ya lo teníamos.' : 'Listo, lo recibimos.'} Tu código es:</p>
        <p className="hk-legal-code">{code}</p>
        <p>Anotalo: sirve para seguir el pedido. {form.done}</p>
      </div>
    )
  }

  return (
    <>
      {form.intro}
      <form className="hk-legal-form" onSubmit={handleSubmit}>
        <label>
          Nombre y apellido
          <input name="name" autoComplete="name" required minLength={2} maxLength={50} />
        </label>
        <label>
          Correo
          <input name="email" type="email" autoComplete="email" required />
        </label>
        <label>
          {form.store}
          <input
            name="orderRef"
            placeholder="mitienda.henkart.com.ar"
            defaultValue={new URLSearchParams(window.location.search).get('tienda') || ''}
            required
            maxLength={100}
          />
        </label>
        {form.topics && (
          <label>
            Motivo
            <select name="topic" defaultValue="" required>
              <option value="" disabled>
                Elegí uno
              </option>
              {Object.entries(form.topics).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {form.reason}
          <textarea
            name="reason"
            rows={5}
            required={form.reasonRequired}
            minLength={form.reasonRequired ? 10 : undefined}
            maxLength={800}
          />
        </label>

        {error && (
          <p className="hk-legal-error" role="alert">
            {error}
          </p>
        )}

        <button type="submit" className="hk-button hk-button-primary" disabled={sending}>
          {sending ? 'Enviando...' : form.submit}
        </button>
      </form>
    </>
  )
}

RequestForm.propTypes = { form: PropTypes.object.isRequired }

const PlatformLegal = ({ path }) => {
  const legalDocument = DOCUMENTS[path]
  const { title } = legalDocument || FORMS[path]

  return (
    <div className="hk-landing hk-legal">
      <Meta
        title={`${title} | Henkart`}
        description={`${title}. Henkart, la plataforma para crear tu tienda online.`}
        canonicalUrl={`https://${env.publicBaseDomain}${path}`}
      />

      <header className="hk-site-header">
        <div className="hk-container hk-nav">
          <a className="hk-logo" href="/" aria-label="Henkart, inicio">
            <BrandLogo height={52} />
          </a>
        </div>
      </header>

      <main className="hk-container hk-legal-main">
        <h1>{title}</h1>
        {legalDocument ? <Document doc={legalDocument.doc} /> : <RequestForm form={FORMS[path]} />}
      </main>

      <footer className="hk-footer">
        <div className="hk-container hk-footer-main">
          <div className="hk-footer-links">
            <PlatformLegalLinks />
          </div>
        </div>
      </footer>
    </div>
  )
}

PlatformLegal.propTypes = { path: PropTypes.string.isRequired }

export default PlatformLegal
