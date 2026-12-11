import React, { useEffect, useState } from 'react'
import PropTypes from 'prop-types'
import { Link } from 'react-router-dom'
import { Alert, Button, CircularProgress, Typography } from '@mui/material'
import Meta from '@components/Meta'
import BreadCrumb from '@components/BreadCrumb'
import Container from '@components/Container'
import tenantService from '../services/tenantService'

// El texto lo escribe el comercio en su panel: se muestra como texto, nunca como HTML.
// Una línea que empieza con un número y un punto ("1. Quién vende") es un título.
export const isHeading = line => /^\d{1,2}\.\s+\S/.test(line) && line.length <= 80

const LegalPage = ({ policy, title }) => {
  const [text, setText] = useState(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true

    setFailed(false)
    setText(null)

    tenantService.getPolicies().then(result => {
      if (!active) return

      if (result.success && result.data?.[policy]) setText(result.data[policy])
      else setFailed(true)
    })

    return () => {
      active = false
    }
  }, [policy, attempt])

  return (
    <>
      <Meta title={title} />
      <BreadCrumb title={title} />
      <Container class1="policy-wrapper py-5 home-wrapper-2">
        <div className="policy">
          {failed && (
            <Alert
              severity="error"
              action={
                <Button color="inherit" size="small" onClick={() => setAttempt(n => n + 1)}>
                  Reintentar
                </Button>
              }
            >
              No pudimos cargar este texto.
            </Alert>
          )}

          {!failed && text === null && <CircularProgress aria-label="Cargando" />}

          {text
            ?.split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean)
            .map((line, index) =>
              isHeading(line) ? (
                <Typography
                  key={index}
                  component="h2"
                  variant="h6"
                  fontWeight={700}
                  sx={{ mt: 3, mb: 1, '&:first-of-type': { mt: 0 } }}
                >
                  {line}
                </Typography>
              ) : (
                <Typography key={index} sx={{ mb: 1.5, maxWidth: '75ch' }}>
                  {line}
                </Typography>
              ),
            )}

          {text && (policy === 'returns' || policy === 'terms') && (
            <Button component={Link} to="/arrepentimiento" variant="outlined" sx={{ mt: 2 }}>
              Botón de arrepentimiento
            </Button>
          )}
        </div>
      </Container>
    </>
  )
}

LegalPage.propTypes = {
  policy: PropTypes.oneOf(['terms', 'privacy', 'returns', 'shipping']).isRequired,
  title: PropTypes.string.isRequired,
}

export default LegalPage
