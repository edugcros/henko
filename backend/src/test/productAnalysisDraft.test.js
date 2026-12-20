import { jest } from '@jest/globals'
// Del análisis de IA al borrador del producto.
//
// La IA no conoce el inventario: una foto no dice cuántas unidades hay en el
// depósito, y el prompt de visión ni siquiera lo pide. Aun así, el borrador
// salía con stock 1 SIEMPRE —la visión nunca devuelve stock y el respaldo era
// `|| 1`—, y si el modelo inventaba un número para una variante, pasaba tal
// cual. Un producto armado desde una foto se vendía con unidades que nadie
// había contado.

import fs from 'fs/promises'
import path from 'path'
import mongoose from 'mongoose'
import { v2 as cloudinary } from 'cloudinary'
import { normalizeVariantSuggestions } from '../services/aiVisionService.js'
import {
  buildProductDraftFromJob,
  createProductFromAnalysisJob,
  describeVisualAnalysisError,
  sanitizeAnalysis,
  uploadImageToStorage,
} from '../controller/productAnalysisController.js'
import Product from '../models/productModel.js'
import ProductAnalysisJob from '../models/productAnalysisJobModel.js'
import CatalogCategory from '../models/catalogCategoryModel.js'
import { normalizeCatalogKey } from '../services/catalogCategoryService.js'
import { connectTestDB, disconnectTestDB, resetCollections } from './testDB.js'
import {
  buildNormalizedDraftFromAnalysis,
  stripNormalizedDraft,
  withNormalizedDraft,
} from '../services/autonomousProductBuilder.js'

const analisis = (extra = {}) => ({
  titulo: 'Casco integral AGV K1',
  descripcion: 'Casco integral con visor.',
  categoria: 'Accesorios',
  subcategoria: 'Cascos',
  marca: 'AGV',
  precio: 250000,
  confidence: 0.9,
  ...extra,
})

describe('IA · no inventa stock', () => {
  test('el borrador normalizado deja la cantidad vacía para que la cargue el comercio', () => {
    expect(buildNormalizedDraftFromAnalysis(analisis()).fields.cantidad).toBeNull()
  })

  test('aunque el modelo devuelva un número, la cantidad no lo toma', () => {
    const draft = buildNormalizedDraftFromAnalysis(analisis({ cantidad: 12, stock: 30 }))

    expect(draft.fields.cantidad).toBeNull()
  })

  test('las variantes que propone la IA no traen stock, aunque el modelo invente uno', () => {
    const [variante] = normalizeVariantSuggestions([
      { attributes: { talle: 'M', color: 'Negro' }, stock: 25, price: 250000 },
    ])

    expect(variante.attributes).toEqual(expect.objectContaining({ talle: 'M' }))
    expect(variante.stock).toBeNull()
  })
})

// ─── PR 11: un solo normalizador ────────────────────────────────────────────
//
// /analyze-visual devolvía el análisis crudo y AddProduct lo normalizaba con su
// propia copia de esta lógica; el import de un análisis de la cola, en cambio,
// mandaba `normalized`. La misma foto llenaba el formulario distinto según por
// dónde llegara. Ahora los dos caminos devuelven withNormalizedDraft.
describe('IA · un solo normalizador para el formulario', () => {
  test('agrega el borrador del formulario sin tocar el análisis', () => {
    const crudo = analisis({
      variantSuggestions: [{ talle: 'M', color: 'Negro', price: 1000 }],
    })

    const respuesta = withNormalizedDraft(crudo)

    expect(respuesta.titulo).toBe('Casco integral AGV K1')
    expect(respuesta.normalized).toEqual(buildNormalizedDraftFromAnalysis(crudo))
    expect(respuesta.normalized.fields.titulo).toBe('Casco integral AGV K1')
  })

  test('las variantes arrancan sin costo, como en AddProduct', () => {
    const { normalized } = withNormalizedDraft(
      analisis({ variantSuggestions: [{ talle: 'M', price: 1000 }] }),
    )

    expect(normalized.variants[0]).toMatchObject({ costoUnitario: null, uiStatus: 'ai' })
  })

  test('si el normalizador falla, devuelve el análisis igual y avisa', () => {
    const roto = analisis()
    Object.defineProperty(roto, 'tags', {
      enumerable: true,
      get: () => {
        throw new Error('análisis malformado')
      },
    })
    const onError = jest.fn()

    const respuesta = withNormalizedDraft(roto, { onError })

    expect(respuesta).toBe(roto)
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'análisis malformado' }),
    )
  })

  test('sin análisis no inventa nada', () => {
    expect(withNormalizedDraft(null)).toBeNull()
  })

  test('al guardar, se saca el borrador y queda solo lo que dijo la IA', () => {
    const crudo = analisis()

    expect(stripNormalizedDraft(withNormalizedDraft(crudo))).toEqual(crudo)
    expect(stripNormalizedDraft(null)).toBeNull()
  })
})

// ─── PR 5: el producto creado desde un análisis lleva SKU ───────────────────
//
// buildProductDraftFromJob armaba el producto SIN SKU. El índice único
// { tenantId, sku } es sparse, pero en un índice compuesto sparse indexa igual
// el documento con sku null (tenantId siempre existe): el segundo producto
// creado así en una tienda fallaba con E11000. createProduct ya generaba uno.

describe('agente · el producto creado desde un análisis lleva SKU', () => {
  const TENANT = new mongoose.Types.ObjectId()

  const trabajo = (extra = {}) => ({
    _id: new mongoose.Types.ObjectId(),
    tenantId: TENANT,
    originalFilename: 'casco.jpg',
    imageUrl: 'https://cdn.test/casco.jpg',
    imageHash: 'abc123',
    source: 'local-folder-agent',
    analysis: {
      titulo: 'Casco integral AGV',
      descripcion: 'Casco con visor',
      categoria: 'Accesorios',
      subcategoria: 'Cascos',
      marca: 'AGV',
      price: 250000,
    },
    ...extra,
  })

  test('sin SKU cargado, se genera uno con el mismo formato que createProduct', () => {
    const draft = buildProductDraftFromJob({ job: trabajo() })

    expect(draft.sku).toMatch(/^CASCO-INTEGRAL-AGV-[A-Z0-9]{6}-[A-Z0-9]+$/)
  })

  test('el SKU que cargó una persona manda: al aprobar o al importar', () => {
    expect(buildProductDraftFromJob({ job: trabajo(), overrides: { sku: ' agv-k1 ' } }).sku).toBe(
      'AGV-K1',
    )
    expect(buildProductDraftFromJob({ job: trabajo({ metadata: { sku: 'imp-77' } }) }).sku).toBe(
      'IMP-77',
    )
  })

  test('guarda el modelo que analizó, no el origen de la imagen', () => {
    const conModelo = trabajo({
      analysis: { ...trabajo().analysis, source: 'gemini-3.1-flash-lite' },
    })

    expect(buildProductDraftFromJob({ job: conModelo }).aiSource).toBe('gemini-3.1-flash-lite')
    // Si el análisis no dice el modelo, queda el origen del trabajo, como antes.
    expect(buildProductDraftFromJob({ job: trabajo() }).aiSource).toBe('local-folder-agent')
  })

  test('el análisis guardado conserva el modelo que lo hizo', () => {
    expect(sanitizeAnalysis({ titulo: 'Casco', source: 'gemini-3.1-flash-lite' }).source).toBe(
      'gemini-3.1-flash-lite',
    )
    expect(sanitizeAnalysis({ titulo: 'Casco' }).source).toBeNull()
  })

  test('el producto queda vinculado al análisis del que salió', () => {
    const job = trabajo()

    expect(String(buildProductDraftFromJob({ job }).aiAgentJobId)).toBe(String(job._id))
  })

  describe('contra Mongo real, con el índice único activo', () => {
    beforeAll(async () => {
      await connectTestDB()
      await resetCollections(Product)
      await Product.createIndexes()
    })

    afterAll(async () => {
      await disconnectTestDB()
    })

    test('el índice está activo: un SKU repetido choca, y sin SKU no', async () => {
      // Sin SKU chocaban mientras el índice fue sparse (ver SKU_INDEX_NAME en
      // productModel.js). El SKU repetido comprueba que el índice existe; si
      // no, el test de abajo pasaría sin probar nada.
      const conSku = sku => ({ ...buildProductDraftFromJob({ job: trabajo() }), sku })
      const sinSku = () => {
        const draft = buildProductDraftFromJob({ job: trabajo() })
        delete draft.sku
        return draft
      }

      await Product.create(sinSku())
      await Product.create(sinSku())
      await Product.create(conSku('REPETIDO'))
      await expect(Product.create(conSku('REPETIDO'))).rejects.toMatchObject({ code: 11000 })
      await resetCollections(Product)
      await Product.createIndexes()
    })

    test('dos productos creados desde análisis en la misma tienda se guardan los dos', async () => {
      await Product.create(buildProductDraftFromJob({ job: trabajo() }))
      await Product.create(buildProductDraftFromJob({ job: trabajo() }))

      expect(
        await Product.countDocuments({ tenantId: TENANT }).setOptions({ tenantId: TENANT }),
      ).toBe(2)
    })
  })
})

// El alta automática (autoCreateProduct) hacía un Product.create pelado. Ahora
// pasa por createProductRecord, el mismo servicio que el alta del panel.
describe('alta automática desde un análisis · mismo servicio que el panel', () => {
  const TENANT = new mongoose.Types.ObjectId()

  const nuevoTrabajo = async (analysis = {}) => {
    const [job] = await ProductAnalysisJob.create(
      [
        {
          tenantId: TENANT,
          imageUrl: 'https://cdn.test/casco.jpg',
          originalFilename: 'casco.jpg',
          source: 'local-folder-agent',
          analysis: {
            titulo: 'Casco integral AGV',
            descripcion: 'Casco con visor',
            categoria: 'Cascos',
            subcategoria: 'Integrales',
            marca: 'AGV',
            source: 'gemini-3.1-flash-lite',
            ...analysis,
          },
        },
      ],
      { tenantId: TENANT },
    )
    return job
  }
  const contar = filtro =>
    Product.countDocuments({ tenantId: TENANT, ...filtro }).setOptions({ tenantId: TENANT })

  beforeAll(async () => {
    await connectTestDB()
    await resetCollections(Product, CatalogCategory)
    await ProductAnalysisJob.deleteMany({}).setOptions({ ignoreTenant: true, platformScope: 'test:fixture-cleanup' })
    await Product.createIndexes()
  })

  afterAll(async () => {
    await disconnectTestDB()
  })

  test('crea el producto, vincula el análisis y arma la plantilla de la subcategoría', async () => {
    const job = await nuevoTrabajo()

    const product = await createProductFromAnalysisJob({ job })

    expect(product.aiAgentJobId.toString()).toBe(job._id.toString())
    expect(product.seo.slug).toBe(product.slug)
    expect(product.sku).toBeTruthy()
    expect(job.createdProductId.toString()).toBe(product._id.toString())
    // Lo que el Product.create pelado no hacía: la plantilla de la categoría.
    const categoria = await CatalogCategory.findOne({
      tenantId: TENANT,
      normalizedName: normalizeCatalogKey('Cascos'),
    })
      .setOptions({ tenantId: TENANT })
      .lean()
    expect(categoria).toBeTruthy()
  })

  test('si el análisis ya tiene producto, no crea otro aunque el trabajo no lo registre', async () => {
    const job = await nuevoTrabajo({ titulo: 'Guantes Alpinestars' })
    const primero = await createProductFromAnalysisJob({ job })

    // El trabajo perdió el vínculo (p. ej. se guardó antes de que terminara).
    job.createdProductId = null
    const segundo = await createProductFromAnalysisJob({ job })

    expect(segundo._id.toString()).toBe(primero._id.toString())
    expect(await contar({ aiAgentJobId: job._id })).toBe(1)
  })

  test('el slug se hace único aunque ya exista uno igual en la tienda', async () => {
    const job = await nuevoTrabajo({ titulo: 'Botas TCX Clima' })
    const ocupado = `botas-tcx-clima-${String(job._id).slice(-8)}`
    await Product.collection.insertOne({
      tenantId: TENANT,
      title: 'Otro producto',
      slug: ocupado,
      sku: `OTRO-${Date.now()}`,
    })

    const product = await createProductFromAnalysisJob({ job })

    expect(product.slug).not.toBe(ocupado)
    expect(product.slug.startsWith(ocupado)).toBe(true)
  })
})

// La respuesta de /analyze-visual cuando el análisis falla. Vivía dentro de la
// ruta; ahora es una función del controlador y se puede probar sin la IA.
describe('analyze-visual · respuesta de un análisis que falló', () => {
  const fallo = (code, extra = {}) => Object.assign(new Error(`falló: ${code}`), { code }, extra)

  test.each([
    ['AI_USAGE_LIMIT_EXCEEDED', 429],
    ['AI_PROVIDER_DISABLED', 503],
    ['AI_PROVIDER_KEY_MALFORMED', 503],
    ['STORAGE_PUBLIC_URL_MISSING', 503],
    ['STORAGE_UNAVAILABLE', 503],
    ['GEMINI_TIMEOUT', 502],
    ['IMAGE_DOWNLOAD_FAILED', 502],
    ['INVALID_IMAGE_MIME', 400],
    ['BLOCKED_PRIVATE_IMAGE_IP', 400],
    ['ALGO_QUE_NADIE_PREVIO', 500],
  ])('%s responde %i', (code, status) => {
    expect(describeVisualAnalysisError(fallo(code)).status).toBe(status)
  })

  test('el mensaje del error llega tal cual, salvo la configuración del proveedor', () => {
    expect(describeVisualAnalysisError(fallo('GEMINI_TIMEOUT')).body).toEqual({
      success: false,
      code: 'GEMINI_TIMEOUT',
      message: 'falló: GEMINI_TIMEOUT',
    })
    // La causa de una key mal cargada es del servidor, no del usuario.
    expect(describeVisualAnalysisError(fallo('AI_PROVIDER_DISABLED')).body.message).toBe(
      'El proveedor de IA no está configurado correctamente en el servidor',
    )
  })

  test('el almacenamiento respeta el estado que trae el error', () => {
    expect(
      describeVisualAnalysisError(fallo('STORAGE_PUBLIC_URL_MISSING', { statusCode: 500 })).status,
    ).toBe(500)
  })

  test('sin código, es un análisis fallido genérico', () => {
    expect(describeVisualAnalysisError(new Error('x')).body.code).toBe('AI_ANALYSIS_FAILED')
  })
})

// Si Cloudinary no acepta la imagen, no se guarda en el disco del servidor: en Render ese
// disco se borra con cada reinicio y el trabajo quedaba apuntando a un archivo que ya no
// existe. El disco queda solo para STORAGE_DRIVER=local.
describe('imagen del análisis · sin disco de respaldo', () => {
  const tenantId = '64b7f00000000000000009a1'
  const carpeta = path.resolve('uploads', 'product-analysis', tenantId)
  const archivo = () => ({
    buffer: Buffer.from('imagen'),
    originalname: 'foto.jpg',
    mimetype: 'image/jpeg',
  })
  const entorno = {}

  beforeEach(() => {
    for (const k of ['STORAGE_DRIVER', 'PUBLIC_URL']) entorno[k] = process.env[k]
    // Cloudinary nunca se llama de verdad: la subida falla como si rechazara la clave.
    jest.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation((opciones, listo) => ({
      on() {
        return this
      },
      end() {
        setImmediate(() => listo(Object.assign(new Error('Invalid api_key'), { http_code: 401 })))
      },
      destroy() {},
    }))
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    for (const [k, v] of Object.entries(entorno)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await fs.rm(carpeta, { recursive: true, force: true })
  })

  test('con Cloudinary, una subida que falla da un error para reintentar y no toca el disco', async () => {
    delete process.env.STORAGE_DRIVER
    process.env.PUBLIC_URL = 'https://api.henko.test'

    const error = await uploadImageToStorage({ file: archivo(), tenantId }).catch(e => e)

    expect(error).toMatchObject({ code: 'STORAGE_UNAVAILABLE', statusCode: 503 })
    expect(describeVisualAnalysisError(error)).toEqual({
      status: 503,
      body: {
        success: false,
        code: 'STORAGE_UNAVAILABLE',
        message: 'No se pudo guardar la imagen. Volvé a intentar en unos minutos.',
      },
    })
    await expect(fs.access(carpeta)).rejects.toThrow()
  })

  test('con STORAGE_DRIVER=local sigue guardando en el disco, como en desarrollo', async () => {
    process.env.STORAGE_DRIVER = 'local'
    process.env.PUBLIC_URL = 'https://api.henko.test'

    const guardada = await uploadImageToStorage({ file: archivo(), tenantId })

    expect(guardada.url).toMatch(
      new RegExp(`^https://api\\.henko\\.test/uploads/product-analysis/${tenantId}/`),
    )
    expect(cloudinary.uploader.upload_stream).not.toHaveBeenCalled()
  })
})
