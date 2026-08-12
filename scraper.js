import { chromium } from 'playwright';
import ExcelJS from 'exceljs';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

const config = {
  email: process.env.LINKEDIN_EMAIL,
  password: process.env.LINKEDIN_PASSWORD,
  applicantsUrl: process.env.APPLICANTS_URL,
  headless: process.env.HEADLESS === 'true',
  delayMs: parseInt(process.env.DELAY_MS) || 2000,
  maxApplicants: parseInt(process.env.MAX_APPLICANTS) || 500,
  stateDir: path.join(__dirname, 'playwright-state'),
  stateFile: path.join(__dirname, 'playwright-state', 'state.json'),
  excelDir: path.join(__dirname, 'output', 'excel'),
  screenshotsDir: path.join(__dirname, 'output', 'screenshots'),
  logsDir: path.join(__dirname, 'logs'),
};

// Asegurar que existen las carpetas de salida (sesión, excel, screenshots, logs)
for (const dir of [config.stateDir, config.excelDir, config.screenshotsDir, config.logsDir]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

// Extrae jobId y rating de la URL de aplicantes (formato nuevo de LinkedIn:
// https://www.linkedin.com/hiring/applicants/?applicationId=...&rating=ALL&jobId=...)
function parseApplicantsUrl(urlStr) {
  const u = new URL(urlStr);
  const jobId = u.searchParams.get('jobId');
  const rating = u.searchParams.get('rating') || 'ALL';
  if (!jobId) {
    throw new Error('No se pudo extraer "jobId" de APPLICANTS_URL. Verifica el formato del link.');
  }
  return { jobId, rating };
}

function buildListUrl(jobId, rating, start) {
  const params = new URLSearchParams({ start: String(start), rating, jobId });
  return `https://www.linkedin.com/hiring/applicants/?${params.toString()}`;
}

function buildDetailUrl(jobId, rating, applicationId) {
  const params = new URLSearchParams({ applicationId, rating, jobId });
  return `https://www.linkedin.com/hiring/applicants/?${params.toString()}`;
}

// Función para esperar un tiempo aleatorio (simular comportamiento humano)
const randomDelay = async (min = 1000, max = 3000) => {
  const delay = Math.floor(Math.random() * (max - min + 1)) + min;
  await new Promise(resolve => setTimeout(resolve, delay));
};

// Función para hacer login manual en LinkedIn
async function loginToLinkedIn(page, context) {
  console.log('🔐 Iniciando sesión en LinkedIn...');
  console.log('📌 Se abrirá el navegador para que hagas login manualmente');
  console.log('⏱️  Tienes 3 minutos para completar el login\n');

  await page.goto('https://www.linkedin.com/login');
  await randomDelay(2000, 3000);

  // Verificar si ya estamos logueados (cookies guardadas)
  const currentUrl = page.url();
  if (currentUrl.includes('/feed') || currentUrl.includes('/mynetwork') || currentUrl.includes('/hiring')) {
    console.log('✅ Ya tienes una sesión activa (cookies guardadas)');
    return true;
  }

  console.log('👉 Por favor, haz login en el navegador que se abrió');
  console.log('   - Ingresa tu email y contraseña');
  console.log('   - Completa cualquier verificación si es necesaria');
  console.log('   - Espera a que cargue tu feed de LinkedIn');
  console.log('   - NO cierres el navegador, el script continuará automáticamente\n');

  // Esperar hasta 3 minutos para que el usuario haga login
  const maxWaitTime = 180000; // 3 minutos
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitTime) {
    await randomDelay(2000, 3000);

    const url = page.url();

    // Verificar si ya estamos en el feed o en la página principal
    if (url.includes('/feed') || url.includes('/mynetwork') || url.includes('/hiring') || url.includes('/in/')) {
      console.log('\n✅ ¡Login exitoso! Guardando sesión para futuros usos...');

      // Guardar el estado de la sesión (cookies, localStorage, etc.)
      await context.storageState({ path: config.stateFile });
      console.log('💾 Sesión guardada. La próxima vez no necesitarás hacer login.\n');

      return true;
    }

    // Mostrar progreso cada 15 segundos
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    if (elapsed % 15 === 0) {
      const remaining = Math.floor((maxWaitTime - (Date.now() - startTime)) / 1000);
      console.log(`⏳ Esperando login... (${remaining}s restantes)`);
    }
  }

  console.log('\n❌ Tiempo de espera agotado. No se pudo completar el login.');
  return false;
}

// Función para extraer datos de un aplicante
// NOTA: en mayo/2026 LinkedIn rediseñó por completo esta vista ("applicant eval"),
// reemplazando las clases BEM semánticas (hiring-applicant-header__name, .a11y-text, etc.)
// por clases CSS atómicas/hasheadas que cambian entre builds (ej. "a2017211", "_381952ee").
// Por eso la extracción ya NO se basa en esas clases, sino en anclas más estables:
// el link al perfil (a[target="_blank"][href*="linkedin.com/in/"]) y el botón "Contacto".
async function extractApplicantData(page, applicantNumber) {
  try {
    const data = {};

    // Esperar a que cargue el panel de detalles
    await randomDelay(2000, 3000);

    // Link del perfil de LinkedIn (ancla estable dentro del header del candidato)
    try {
      const profileLink = page.locator('a[target="_blank"][href*="linkedin.com/in/"]').first();
      if (await profileLink.count() > 0) {
        const href = await profileLink.getAttribute('href');
        data.linkedinUrl = href.split('?')[0];
        console.log(`   🔗 LinkedIn URL encontrado: ${data.linkedinUrl}`);
      } else {
        data.linkedinUrl = 'No disponible';
      }
    } catch (e) {
      console.log(`   ❌ Error extrayendo LinkedIn URL: ${e.message}`);
      data.linkedinUrl = 'No disponible';
    }

    // Nombre, headline, ubicación: se leen como texto plano del bloque que envuelve
    // el link del perfil (subiendo por los ancestros hasta encontrar un bloque con
    // varias líneas de texto), ya que no hay encabezados semánticos (h1/h2) ni
    // clases estables para el nombre.
    try {
      const headerText = await page.evaluate(() => {
        const link = document.querySelector('a[target="_blank"][href*="linkedin.com/in/"]');
        if (!link) return null;
        let node = link;
        for (let i = 0; i < 10 && node; i++) {
          node = node.parentElement;
          if (node && node.innerText && node.innerText.trim().split('\n').filter(Boolean).length >= 3 && node.innerText.length < 600) {
            return node.innerText;
          }
        }
        return node ? node.innerText : null;
      });

      if (headerText) {
        const lines = headerText.split('\n').map(l => l.trim()).filter(Boolean);
        data.nombre = lines[0] || 'No disponible';

        // Descartar líneas de metadata: grado de conexión ("• 2º"), "Solicitado hace...",
        // "Invitado a solicitar", separadores sueltos ("•").
        const infoLines = lines.slice(1).filter(l =>
          l !== '•' &&
          !/^•?\s*\d+º$/.test(l) &&
          !/^Solicitad[oa]/i.test(l) &&
          !/^Invitado a solicitar$/i.test(l)
        );

        data.experienciaActual = infoLines[0] || 'No disponible';
        data.ubicacion = infoLines[1] || 'No disponible';
      } else {
        data.nombre = 'No disponible';
        data.experienciaActual = 'No disponible';
        data.ubicacion = 'No disponible';
      }
    } catch (e) {
      console.log(`   ❌ Error extrayendo header: ${e.message}`);
      data.nombre = data.nombre || 'No disponible';
      data.experienciaActual = data.experienciaActual || 'No disponible';
      data.ubicacion = data.ubicacion || 'No disponible';
    }

    // Email y teléfono - se revelan al abrir el menú "Contacto"
    try {
      const contactBtn = page.getByRole('button', { name: /Contacto|Contact/i }).first();
      if (await contactBtn.count() > 0) {
        await contactBtn.click();
        await randomDelay(1500, 2500);

        const mailtoLink = page.locator('a[href^="mailto:"]').first();
        if (await mailtoLink.count() > 0) {
          const href = await mailtoLink.getAttribute('href');
          const emailMatch = href.match(/mailto:([^?]+)/i);
          data.email = emailMatch ? emailMatch[1] : 'No disponible';
          console.log(`   📧 Email encontrado: ${data.email}`);
        } else {
          data.email = 'No disponible';
        }

        const menu = page.locator('[role="menu"], [role="dialog"]').first();
        if (await menu.count() > 0) {
          const menuText = await menu.innerText();
          const phoneMatch = menuText.match(/(\+?\d[\d\s()-]{6,}\d)/);
          if (phoneMatch) {
            data.telefono = phoneMatch[1].trim();
            console.log(`   📞 Teléfono encontrado: ${data.telefono}`);
          } else {
            data.telefono = 'No disponible';
          }
        } else {
          data.telefono = 'No disponible';
        }

        await page.keyboard.press('Escape');
        await randomDelay(300, 600);
      } else {
        console.log('   ⚠️  No se encontró el botón "Contacto"');
        data.email = 'No disponible';
        data.telefono = 'No disponible';
      }
    } catch (e) {
      console.log(`   ❌ Error extrayendo email/teléfono: ${e.message}`);
      data.email = data.email || 'No disponible';
      data.telefono = data.telefono || 'No disponible';
    }

    // Años de experiencia - se infieren del texto de la sección "Requisitos"
    // (LinkedIn suele redactar frases como "The candidate has 4 years of experience...")
    try {
      const pageText = await page.locator('body').innerText();
      // IMPORTANTE: el texto de "Requisitos" mezcla dos frases con números de años:
      // el requisito del puesto ("At least 3 years...", aparece primero) y la evaluación
      // de IA sobre el candidato puntual ("The candidate has 4 years...", aparece después).
      // Solo se acepta un valor cuando el número está atribuido explícitamente al
      // candidato/postulante; si LinkedIn redacta la evaluación de otra forma (ej. "The
      // applicant..."), se prefiere "No especificado" antes que arriesgar tomar el
      // mínimo del requisito como si fuera el dato real.
      const yearsPatterns = [
        /(?:candidate|applicant|candidato|postulante|solicitante)\b[^.]{0,80}?(\d+)\+?\s*(?:years?|años?)/i,
        /(\d+)\+?\s*(?:years?|años?)[^.]{0,80}?\b(?:candidate|applicant|candidato|postulante|solicitante)\b/i
      ];

      data.anosExperiencia = 'No especificado';
      for (const pattern of yearsPatterns) {
        const match = pageText.match(pattern);
        if (match && match[1]) {
          data.anosExperiencia = match[1];
          break;
        }
      }
    } catch (e) {
      data.anosExperiencia = 'No especificado';
    }

    // Link del CV - LinkedIn ya no expone un href directo; al hacer clic en
    // "Reanudar"/"Resume" abre un visor interno que dispara una petición al
    // documento firmado (URL con token de expiración corta). Se captura por red.
    try {
      const resumeLink = page.getByRole('link', { name: /Reanudar|Resume|Currículum|CV/i }).first();
      if (await resumeLink.count() > 0) {
        const responsePromise = page.waitForResponse(
          res => /recruiter-candidate-document-master-manifest/i.test(res.url()),
          { timeout: 8000 }
        ).catch(() => null);
        await resumeLink.click({ timeout: 5000 }).catch(() => {});
        const response = await responsePromise;
        data.cvUrl = response ? response.url() : 'No disponible';
        if (response) {
          console.log('   📄 CV (link temporal) encontrado');
        }
        await page.keyboard.press('Escape').catch(() => {});
        await randomDelay(300, 600);
      } else {
        data.cvUrl = 'No disponible';
      }
    } catch (e) {
      data.cvUrl = 'No disponible';
    }

    console.log(`✅ Datos extraídos para: ${data.nombre}`);
    console.log(`   Email: ${data.email}`);
    console.log(`   LinkedIn: ${data.linkedinUrl}`);
    console.log(`   Teléfono: ${data.telefono}`);

    return data;

  } catch (error) {
    console.error('❌ Error extrayendo datos:', error.message);
    return null;
  }
}

// Función para navegar por todos los aplicantes
async function scrapeApplicants() {
  const { jobId, rating } = parseApplicantsUrl(config.applicantsUrl);
  console.log(`🧭 jobId=${jobId} rating=${rating}\n`);

  const browser = await chromium.launch({
    headless: config.headless,
    slowMo: 50 // Simular comportamiento humano
  });

  // Cargar estado de sesión si existe
  let contextOptions = {
    viewport: { width: 1920, height: 1080 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36'
  };

  if (fs.existsSync(config.stateFile)) {
    console.log('📂 Cargando sesión guardada...');
    contextOptions.storageState = config.stateFile;
  }

  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  try {
    // Login (o verificar sesión existente)
    const loginSuccess = await loginToLinkedIn(page, context);
    if (!loginSuccess) {
      throw new Error('No se pudo iniciar sesión');
    }

    // --- FASE 1: recolectar los applicationId de todas las páginas de la lista ---
    // La lista ahora usa componentkey="paginatedApplicantCard-{applicationId}" en cada
    // tarjeta, que es un ancla estable (a diferencia de las clases hasheadas del resto
    // del DOM). Se pagina con ?start=0,25,50,... hasta que una página no devuelva tarjetas.
    const applicationIds = [];
    const pageSize = 25;
    let start = 0;

    while (applicationIds.length < config.maxApplicants) {
      const listUrl = buildListUrl(jobId, rating, start);
      console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
      console.log(`📄 Listando candidatos desde start=${start}`);
      console.log(`🔗 URL: ${listUrl}`);
      console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);

      try {
        await page.goto(listUrl, { timeout: 60000, waitUntil: 'domcontentloaded' });
      } catch (error) {
        console.log('⚠️  Timeout al cargar la lista, intentando continuar...');
      }

      await randomDelay(4000, 6000);

      if (start === 0) {
        const screenshotPath = path.join(config.screenshotsDir, 'initial_page.png');
        await page.screenshot({ path: screenshotPath, fullPage: true });
        console.log(`📸 Screenshot inicial guardado: ${path.relative(__dirname, screenshotPath)}\n`);
      }

      const cardLinks = await page.locator('a[componentkey^="paginatedApplicantCard-"]').all();
      const idsThisPage = [];
      for (const link of cardLinks) {
        const ck = await link.getAttribute('componentkey');
        const id = ck.replace('paginatedApplicantCard-', '');
        if (id && !applicationIds.includes(id)) idsThisPage.push(id);
      }

      console.log(`✅ ${idsThisPage.length} candidatos encontrados en esta página`);

      if (idsThisPage.length === 0) {
        console.log('⏹️  Página vacía, se asume fin de la lista.\n');
        break;
      }

      applicationIds.push(...idsThisPage);

      if (idsThisPage.length < pageSize) {
        // Última página (menos de 25 resultados)
        break;
      }

      start += pageSize;
    }

    const idsToProcess = applicationIds.slice(0, config.maxApplicants);

    console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    console.log(`📋 Total de candidatos a procesar: ${idsToProcess.length}`);
    console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);

    // --- FASE 2: visitar el detalle de cada candidato y extraer sus datos ---
    const applicants = [];

    for (let i = 0; i < idsToProcess.length; i++) {
      const applicationId = idsToProcess[i];
      const globalApplicantNumber = i + 1;

      console.log(`\n🔍 Procesando candidato ${globalApplicantNumber}/${idsToProcess.length} (applicationId=${applicationId})...`);

      try {
        const detailUrl = buildDetailUrl(jobId, rating, applicationId);
        await page.goto(detailUrl, { timeout: 60000, waitUntil: 'domcontentloaded' });
        await randomDelay(config.delayMs, config.delayMs + 1000);

        const applicantData = await extractApplicantData(page, globalApplicantNumber);
        if (applicantData) {
          applicants.push({ id: globalApplicantNumber, applicationId, ...applicantData });
        }
      } catch (error) {
        console.log(`❌ Error procesando candidato ${applicationId}:`, error.message);
        continue;
      }
    }

    console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    console.log(`✅ SCRAPING COMPLETADO`);
    console.log(`📊 Total de aplicantes procesados: ${applicants.length}`);
    console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);

    return applicants;

  } catch (error) {
    console.error('❌ Error durante el scraping:', error);
    throw error;
  } finally {
    await browser.close();
  }
}

// Función para guardar en Excel
async function saveToExcel(applicants) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Aplicantes');

  // Definir columnas
  worksheet.columns = [
    { header: 'ID', key: 'id', width: 10 },
    { header: 'Application ID', key: 'applicationId', width: 18 },
    { header: 'Nombre', key: 'nombre', width: 30 },
    { header: 'Email', key: 'email', width: 30 },
    { header: 'Teléfono', key: 'telefono', width: 20 },
    { header: 'LinkedIn URL', key: 'linkedinUrl', width: 50 },
    { header: 'Ubicación', key: 'ubicacion', width: 30 },
    { header: 'Experiencia Actual', key: 'experienciaActual', width: 50 },
    { header: 'Años de Experiencia', key: 'anosExperiencia', width: 20 },
    { header: 'CV URL', key: 'cvUrl', width: 50 },
  ];

  // Agregar datos
  applicants.forEach(applicant => {
    worksheet.addRow(applicant);
  });

  // Estilo para el encabezado
  worksheet.getRow(1).font = { bold: true };
  worksheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0A66C2' } // Color azul de LinkedIn
  };
  worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };

  // Guardar archivo
  const filename = `linkedin_applicants_${new Date().toISOString().split('T')[0]}.xlsx`;
  const filePath = path.join(config.excelDir, filename);
  await workbook.xlsx.writeFile(filePath);
  console.log(`\n💾 Archivo guardado: ${path.relative(__dirname, filePath)}`);
}

// Ejecutar el scraper
async function main() {
  console.log('🚀 Iniciando scraper de aplicantes de LinkedIn...\n');

  // Validar configuración
  if (!config.email || !config.password) {
    console.error('❌ Error: Debes configurar LINKEDIN_EMAIL y LINKEDIN_PASSWORD en el archivo .env');
    process.exit(1);
  }

  if (!config.applicantsUrl) {
    console.error('❌ Error: Debes configurar APPLICANTS_URL en el archivo .env');
    process.exit(1);
  }

  try {
    const applicants = await scrapeApplicants();

    if (applicants.length > 0) {
      await saveToExcel(applicants);
      console.log('\n✅ ¡Proceso completado exitosamente!');
    } else {
      console.log('\n⚠️  No se extrajeron datos de aplicantes');
    }
  } catch (error) {
    console.error('\n❌ Error fatal:', error);
    process.exit(1);
  }
}

// Ejecutar
main();
