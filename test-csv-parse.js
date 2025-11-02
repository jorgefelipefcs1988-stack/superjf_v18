// Script para probar el parseo del CSV
const fs = require('fs');
const path = require('path');

const csvPath = path.join(__dirname, 'users-consolidated-2025-CORREGIDO.csv');

console.log('📂 Leyendo archivo:', csvPath);

const content = fs.readFileSync(csvPath, 'utf8');
const lines = content.split('\n');

console.log('📊 Total de líneas:', lines.length);
console.log('📋 Primera línea (headers):', lines[0]);
console.log('📋 Caracteres del primer header:', [...lines[0].split(',')[0]].map(c => `${c} (${c.charCodeAt(0)})`).join(' '));

// Detectar BOM
if (content.charCodeAt(0) === 0xFEFF || content.charCodeAt(0) === 0xEFBBBF) {
  console.log('⚠️ BOM UTF-8 detectado al inicio del archivo');
} else {
  console.log('✅ No hay BOM al inicio');
}

// Parsear headers
const rawHeaders = lines[0].split(',');
console.log('\n📋 Headers parseados:', rawHeaders);

// Limpiar headers
const cleanHeaders = rawHeaders.map((h, index) => {
  let header = h;
  // Remover BOM del primer header
  if (index === 0 && header.charCodeAt(0) === 0xFEFF) {
    header = header.substring(1);
    console.log('🧹 BOM removido del primer header');
  }
  // Remover \r
  header = header.replace(/\r/g, '');
  return header.toLowerCase().trim().replace(/\s+/g, '');
});

console.log('✅ Headers limpios:', cleanHeaders);

// Validar campos requeridos
const requiredFields = ['role', 'name'];
const missingFields = requiredFields.filter(f => !cleanHeaders.includes(f));

if (missingFields.length > 0) {
  console.error('❌ Faltan campos requeridos:', missingFields);
} else {
  console.log('✅ Todos los campos requeridos están presentes');
}

// Mostrar algunas filas de ejemplo
console.log('\n📋 Primeras 3 filas de datos:');
for (let i = 1; i <= Math.min(3, lines.length - 1); i++) {
  const values = lines[i].split(',');
  const row = {};
  cleanHeaders.forEach((h, idx) => {
    row[h] = values[idx];
  });
  console.log(`Fila ${i}:`, row);
}

console.log('\n✅ Análisis completado');
