import React from 'react'
import { useDispatch } from 'react-redux'
import * as yup from 'yup'
import { useFormik } from 'formik'
import toast from 'react-hot-toast'
// contactSlice/contactService nunca enviaban nada al backend (bug real de
// firma de apiRequest, arrastraba restos de copy-paste de un servicio de
// login) — createEnquiry es la misma feature ya probada en producción,
// usada por el flujo de "Preguntar" de SingleProduct.js.
import { createEnquiry } from '@features/enquiries/enquirySlice'
import Meta from '@components/Meta.js'
import BreadCrumb from '@components/BreadCrumb.js'
import Container from '@components/Container.js'
import { AiOutlineHome, AiOutlineMail } from 'react-icons/ai'
import { BiPhoneCall } from 'react-icons/bi'
import { useTenant } from '../contexts/TenantContext'

const Contact = () => {
  const dispatch = useDispatch()
  const { themeConfig } = useTenant()
  const { address, contactPhone, contactEmail } = themeConfig?.storeInfo || {}

  const contactSchema = yup.object({
    name: yup.string().trim().required('El nombre es obligatorio'),
    comment: yup.string().trim().required('El comentario es obligatorio'),
    email: yup.string().trim().email('Email inválido').required('El email es obligatorio'),
    mobile: yup
      .string()
      .trim()
      .matches(/^\+?[0-9()\-\s]{10,20}$/, 'Teléfono inválido, incluí el código de área')
      .required('El teléfono es obligatorio'),
  })

  const formik = useFormik({
    initialValues: {
      name: '',
      email: '',
      mobile: '',
      comment: '',
    },
    validationSchema: contactSchema,
    onSubmit: async (values, { resetForm }) => {
      try {
        await dispatch(createEnquiry(values)).unwrap()
        toast.success('¡Consulta enviada! Nos pondremos en contacto pronto.')
        resetForm()
      } catch (error) {
        const message =
          typeof error === 'string' ? error : error?.message || 'No se pudo enviar la consulta'
        toast.error(message)
      }
    },
  })

  return (
    <>
      <Meta title={'Contacto'} />
      <BreadCrumb title="Contacto" />
      <Container class1="contact-wrapper py-5 home-wrapper-2">
        <div className="row">
          <div className="col-12">
            <div className="contact-inner-wrapper d-flex justify-content-between ">
              <div>
                <h3 className="contact-title mb-4">Escribinos</h3>
                <form
                  action=""
                  onSubmit={formik.handleSubmit}
                  className="d-flex flex-column gap-15"
                >
                  <div>
                    <input
                      type="text"
                      className="form-control"
                      placeholder="Nombre"
                      aria-label="Nombre"
                      name="name"
                      onChange={formik.handleChange('name')}
                      onBlur={formik.handleBlur('name')}
                      value={formik.values.name}
                    />
                    <div className="errors">{formik.touched.name && formik.errors.name}</div>
                  </div>
                  <div>
                    <input
                      type="email"
                      className="form-control"
                      placeholder="Correo"
                      aria-label="Correo"
                      name="email"
                      onChange={formik.handleChange('email')}
                      onBlur={formik.handleBlur('email')}
                      value={formik.values.email}
                    />
                    <div className="errors">{formik.touched.email && formik.errors.email}</div>
                  </div>
                  <div>
                    <input
                      type="tel"
                      className="form-control"
                      placeholder="Teléfono"
                      aria-label="Teléfono"
                      name="mobile"
                      onChange={formik.handleChange('mobile')}
                      onBlur={formik.handleBlur('mobile')}
                      value={formik.values.mobile}
                    />
                    <div className="errors">{formik.touched.mobile && formik.errors.mobile}</div>
                  </div>
                  <div>
                    <textarea
                      id=""
                      className="w-100 form-control"
                      cols="30"
                      rows="4"
                      placeholder="Tu consulta"
                      aria-label="Tu consulta"
                      name="comment"
                      onChange={formik.handleChange('comment')}
                      onBlur={formik.handleBlur('comment')}
                      value={formik.values.comment}
                    ></textarea>
                    <div className="errors">{formik.touched.comment && formik.errors.comment}</div>
                  </div>
                  <div>
                    <button
                      type="submit"
                      className="button border-0"
                      disabled={formik.isSubmitting}
                    >
                      {formik.isSubmitting ? 'Enviando...' : 'Enviar'}
                    </button>
                  </div>
                </form>
              </div>
              {(address || contactPhone || contactEmail) && (
                <div>
                  <h3 className="contact-title mb-4">Datos de contacto</h3>
                  <ul className="ps-0">
                    {address && (
                      <li className="mb-3 d-flex gap-15 align-items-center">
                        <AiOutlineHome className="fs-5" />
                        <address className="mb-0">{address}</address>
                      </li>
                    )}
                    {contactPhone && (
                      <li className="mb-3 d-flex gap-15 align-items-center">
                        <BiPhoneCall className="fs-5" />
                        <a href={`tel:${contactPhone}`}>{contactPhone}</a>
                      </li>
                    )}
                    {contactEmail && (
                      <li className="mb-3 d-flex gap-15 align-items-center">
                        <AiOutlineMail className="fs-5" />
                        <a href={`mailto:${contactEmail}`}>{contactEmail}</a>
                      </li>
                    )}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      </Container>
    </>
  )
}

export default Contact
