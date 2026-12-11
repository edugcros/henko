import React, { useState } from 'react'
import { useFormik } from 'formik'
import * as yup from 'yup'
import { Link } from 'react-router-dom'
import { Alert, Button, Stack, TextField, Typography } from '@mui/material'
import Meta from '@components/Meta'
import BreadCrumb from '@components/BreadCrumb'
import Container from '@components/Container'
import { createWithdrawal } from '@features/enquiries/enquiryService'

// Botón de arrepentimiento (Disposición 954/2025). Por ley no puede pedir cuenta ni más
// trámites, así que los datos son los mínimos para identificar la compra: no agregar campos
// obligatorios.
const schema = yup.object({
  name: yup.string().trim().min(2, 'Escribí tu nombre').required('Escribí tu nombre'),
  email: yup
    .string()
    .trim()
    .email('Revisá el formato del correo')
    .required('Escribí el correo con el que compraste'),
  orderRef: yup.string().trim().required('Escribí el número de pedido o qué compraste'),
  reason: yup.string().trim(),
})

const Arrepentimiento = () => {
  const [code, setCode] = useState('')
  const [repeated, setRepeated] = useState(false)
  const [error, setError] = useState('')

  const formik = useFormik({
    initialValues: { name: '', email: '', orderRef: '', reason: '' },
    validationSchema: schema,
    onSubmit: async values => {
      setError('')

      const response = await createWithdrawal(schema.cast(values))

      if (response?.success && response.data?.code) {
        setRepeated(Boolean(response.data.repeated))
        setCode(response.data.code)
      } else setError(response?.message || 'No pudimos enviar el pedido. Probá de nuevo.')
    },
  })

  const field = (name, helper = ' ') => ({
    id: `arrepentimiento-${name}`,
    fullWidth: true,
    ...formik.getFieldProps(name),
    error: Boolean(formik.touched[name] && formik.errors[name]),
    helperText: (formik.touched[name] && formik.errors[name]) || helper,
  })

  return (
    <>
      <Meta title="Botón de arrepentimiento" />
      <BreadCrumb title="Botón de arrepentimiento" />
      <Container class1="policy-wrapper py-5 home-wrapper-2">
        <div className="policy">
          {code ? (
            <Stack spacing={2} role="status" sx={{ maxWidth: '65ch' }}>
              <Typography component="h1" variant="h5" fontWeight={700}>
                {repeated ? 'Ya teníamos tu pedido' : 'Recibimos tu pedido'}
              </Typography>
              <Typography>Tu código es:</Typography>
              <Typography sx={{ fontSize: 28, fontWeight: 700, letterSpacing: '0.04em' }}>
                {code}
              </Typography>
              <Typography>
                Anotalo: sirve para seguir el pedido. La tienda te va a escribir a{' '}
                {formik.values.email.trim()} para coordinar la devolución.
              </Typography>
            </Stack>
          ) : (
            <Stack
              component="form"
              noValidate
              onSubmit={formik.handleSubmit}
              spacing={2}
              sx={{ maxWidth: 560 }}
            >
              <Typography component="h1" variant="h5" fontWeight={700}>
                ¿Te arrepentiste de tu compra?
              </Typography>
              <Typography>
                Tenés 10 días corridos desde que recibiste el producto para devolverlo, sin dar
                explicaciones y sin gastos. No hace falta tener una cuenta.{' '}
                <Link to="/refund-policy">Ver cambios y devoluciones</Link>
              </Typography>

              <TextField label="Nombre y apellido" autoComplete="name" {...field('name')} />
              <TextField
                label="Correo con el que compraste"
                type="email"
                autoComplete="email"
                {...field('email')}
              />
              <TextField
                label="Número de pedido o producto"
                {...field(
                  'orderRef',
                  'El número está en el correo de tu compra. Si no lo tenés, contanos qué compraste.',
                )}
                inputProps={{ maxLength: 100 }}
              />
              <TextField
                label="Motivo (opcional)"
                multiline
                minRows={3}
                {...field('reason')}
                inputProps={{ maxLength: 500 }}
              />

              {error && <Alert severity="error">{error}</Alert>}

              <Button
                type="submit"
                variant="contained"
                size="large"
                disabled={formik.isSubmitting}
                sx={{ alignSelf: 'flex-start' }}
              >
                {formik.isSubmitting ? 'Enviando...' : 'Pedir la devolución'}
              </Button>
            </Stack>
          )}
        </div>
      </Container>
    </>
  )
}

export default Arrepentimiento
