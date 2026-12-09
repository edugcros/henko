import React, { useEffect } from 'react'
import PropTypes from 'prop-types'

const upsertMeta = (selector, attribute, value) => {
  if (!value) return

  let element = document.head.querySelector(selector)

  if (!element) {
    element = document.createElement('meta')
    document.head.appendChild(element)
  }

  element.setAttribute(attribute, value)
}

const Meta = ({ title, description, canonicalUrl }) => {
  useEffect(() => {
    if (title) {
      document.title = title
      upsertMeta('meta[property="og:title"]', 'content', title)
      upsertMeta('meta[name="twitter:title"]', 'content', title)
    }

    if (description !== undefined && description !== null) {
      upsertMeta('meta[name="description"]', 'content', description)
      upsertMeta('meta[property="og:description"]', 'content', description)
      upsertMeta('meta[name="twitter:description"]', 'content', description)
    }

    // El canonical es opt-in: solo las páginas que conocen su URL pública
    // deben declararlo. Nunca se deduce del dominio de plataforma, porque
    // este componente también se usa en storefronts multi-tenant.
    if (canonicalUrl) {
      let canonical = document.head.querySelector('link[rel="canonical"]')

      if (!canonical) {
        canonical = document.createElement('link')
        canonical.setAttribute('rel', 'canonical')
        document.head.appendChild(canonical)
      }

      canonical.setAttribute('href', canonicalUrl)
      upsertMeta('meta[property="og:url"]', 'content', canonicalUrl)
    }
  }, [title, description, canonicalUrl])

  return null
}

Meta.propTypes = {
  title: PropTypes.string.isRequired,
  description: PropTypes.string,
  canonicalUrl: PropTypes.string,
}

export default Meta
