// Firestore Database Service - Equivalente a sql-database.ts
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  Timestamp,
  QueryConstraint,
  DocumentData,
  writeBatch,
} from 'firebase/firestore';
import { getFirestoreInstance, isFirebaseEnabled } from './firebase-config';

// Interfaces compatibles con tu sistema actual
export interface GradeRecord {
  id: string;
  testId: string;
  studentId: string;
  studentName: string;
  score: number;
  courseId: string | null;
  sectionId: string | null;
  subjectId: string | null;
  title: string;
  gradedAt: string; // ISO
  year: number;
  type: 'tarea' | 'prueba' | 'evaluacion';
  createdAt: string;
  updatedAt: string;
}

export interface AttendanceRecord {
  id: string;
  date: string; // ISO
  courseId: string | null;
  sectionId: string | null;
  studentId: string;
  status: string;
  present: boolean;
  comment: string | null;
  createdAt: string;
  updatedAt: string;
  year: number;
}

export interface ActivityRecord {
  id: string;
  taskType: string;
  title: string;
  subjectId: string | null;
  subjectName: string | null;
  courseId: string | null;
  sectionId: string | null;
  createdAt: string;
  startAt: string | null;
  openAt: string | null;
  dueDate: string | null;
  status: string;
  assignedById: string | null;
  assignedByName: string | null;
  year: number;
}

/**
 * Servicio de base de datos Firestore
 * Reemplaza a SQLDatabaseService manteniendo la misma API
 */
export class FirestoreDatabaseService {
  private static _instance: FirestoreDatabaseService | null = null;

  static instance() {
    if (!this._instance) this._instance = new FirestoreDatabaseService();
    return this._instance;
  }

  private getDb() {
    const db = getFirestoreInstance();
    if (!db) {
      console.error('❌ Firestore no está inicializado. Verifica:');
      console.error('  1. NEXT_PUBLIC_USE_FIREBASE=true en .env.local');
      console.error('  2. Credenciales de Firebase configuradas');
      console.error('  3. Reiniciar el servidor de desarrollo');
      throw new Error('Firestore no está inicializado');
    }
    return db;
  }

  /**
   * Test de conexión a Firestore
   */
  async testConnection(): Promise<{ success: boolean; error?: string }> {
    try {
      if (!isFirebaseEnabled()) {
        return { success: false, error: 'Firestore no está habilitado' };
      }

      const db = this.getDb();
      
      // Intentar leer un documento de prueba
      const testRef = doc(db, '_health_check', 'test');
      await setDoc(testRef, { timestamp: Timestamp.now() }, { merge: true });
      await getDoc(testRef);
      
      return { success: true };
    } catch (error: any) {
      console.error('Error en testConnection:', error);
      return { 
        success: false, 
        error: `Firestore error: ${error.message || String(error)}` 
      };
    }
  }

  // ==================== GRADES ====================

  /**
   * Guarda múltiples calificaciones (batch con límite de 100 por lote)
   */
  async saveGrades(grades: GradeRecord[]): Promise<{ success: boolean; error?: string }> {
    try {
      const db = this.getDb();
      const BATCH_SIZE = 100; // Reducido para evitar "Transaction too big"
      let processed = 0;

      // Dividir en lotes pequeños
      for (let i = 0; i < grades.length; i += BATCH_SIZE) {
        const batch = writeBatch(db);
        const chunk = grades.slice(i, i + BATCH_SIZE);

        for (const grade of chunk) {
          const courseId = grade.courseId || 'sin_curso';
          const gradeRef = doc(db, `courses/${courseId}/grades`, grade.id);
          
          const firestoreGrade = this.toFirestoreGrade(grade);
          batch.set(gradeRef, firestoreGrade, { merge: true });
        }

        await batch.commit();
        processed += chunk.length;
        console.log(`✅ Guardadas ${processed}/${grades.length} calificaciones`);
      }

      return { success: true };
    } catch (error: any) {
      console.error('Error guardando calificaciones:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Obtiene calificaciones por año
   */
  async getGradesByYear(year: number): Promise<GradeRecord[]> {
    try {
      const db = this.getDb();
      const allGrades: GradeRecord[] = [];

      // Obtener todos los cursos
      const coursesSnapshot = await getDocs(collection(db, 'courses'));
      
      // Para cada curso, obtener calificaciones del año
      for (const courseDoc of coursesSnapshot.docs) {
        const gradesRef = collection(db, `courses/${courseDoc.id}/grades`);
        const q = query(gradesRef, where('year', '==', year));
        const gradesSnapshot = await getDocs(q);
        
        gradesSnapshot.forEach(doc => {
          allGrades.push(this.fromFirestoreGrade(doc.data()));
        });
      }

      return allGrades;
    } catch (error) {
      console.error('Error obteniendo calificaciones:', error);
      return [];
    }
  }

  /**
   * Obtiene calificaciones por estudiante
   */
  async getGradesByStudent(studentId: string, year?: number): Promise<GradeRecord[]> {
    try {
      const db = this.getDb();
      const allGrades: GradeRecord[] = [];

      const coursesSnapshot = await getDocs(collection(db, 'courses'));
      
      for (const courseDoc of coursesSnapshot.docs) {
        const gradesRef = collection(db, `courses/${courseDoc.id}/grades`);
        const constraints: QueryConstraint[] = [where('studentId', '==', studentId)];
        
        if (year) constraints.push(where('year', '==', year));
        
        const q = query(gradesRef, ...constraints, orderBy('gradedAt', 'desc'));
        const gradesSnapshot = await getDocs(q);
        
        gradesSnapshot.forEach(doc => {
          allGrades.push(this.fromFirestoreGrade(doc.data()));
        });
      }

      return allGrades;
    } catch (error) {
      console.error('Error obteniendo calificaciones por estudiante:', error);
      return [];
    }
  }

  /**
   * Elimina todas las calificaciones de un año
   */
  async deleteGradesByYear(year: number): Promise<{ success: boolean; deleted: number; error?: string }> {
    try {
      const db = this.getDb();
      let deleted = 0;

      const coursesSnapshot = await getDocs(collection(db, 'courses'));
      
      for (const courseDoc of coursesSnapshot.docs) {
        const gradesRef = collection(db, `courses/${courseDoc.id}/grades`);
        const q = query(gradesRef, where('year', '==', year));
        const gradesSnapshot = await getDocs(q);
        
        const batch = writeBatch(db);
        gradesSnapshot.forEach(doc => {
          batch.delete(doc.ref);
          deleted++;
        });
        
        if (gradesSnapshot.size > 0) {
          await batch.commit();
        }
      }

      return { success: true, deleted };
    } catch (error: any) {
      console.error('Error eliminando calificaciones:', error);
      return { success: false, deleted: 0, error: error.message };
    }
  }

  // ==================== ATTENDANCE ====================

  /**
   * Guarda registros de asistencia (batch con límite de 100 por lote)
   */
  async saveAttendance(records: AttendanceRecord[]): Promise<{ success: boolean; error?: string }> {
    try {
      const db = this.getDb();
      const BATCH_SIZE = 100; // Reducido para evitar "Transaction too big"
      let processed = 0;

      // Dividir en lotes pequeños
      for (let i = 0; i < records.length; i += BATCH_SIZE) {
        const batch = writeBatch(db);
        const chunk = records.slice(i, i + BATCH_SIZE);

        for (const record of chunk) {
          const courseId = record.courseId || 'sin_curso';
          const attRef = doc(db, `courses/${courseId}/attendance`, record.id);
          
          const firestoreRecord = this.toFirestoreAttendance(record);
          batch.set(attRef, firestoreRecord, { merge: true });
        }

        await batch.commit();
        processed += chunk.length;
        console.log(`✅ Guardados ${processed}/${records.length} registros de asistencia`);
      }

      return { success: true };
    } catch (error: any) {
      console.error('Error guardando asistencia:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Obtiene asistencia por año
   */
  async getAttendanceByYear(year: number): Promise<AttendanceRecord[]> {
    try {
      const db = this.getDb();
      const allAttendance: AttendanceRecord[] = [];

      const coursesSnapshot = await getDocs(collection(db, 'courses'));
      
      for (const courseDoc of coursesSnapshot.docs) {
        const attRef = collection(db, `courses/${courseDoc.id}/attendance`);
        const q = query(attRef, where('year', '==', year));
        const attSnapshot = await getDocs(q);
        
        attSnapshot.forEach(doc => {
          allAttendance.push(this.fromFirestoreAttendance(doc.data()));
        });
      }

      return allAttendance;
    } catch (error) {
      console.error('Error obteniendo asistencia:', error);
      return [];
    }
  }

  /**
   * Elimina registros de asistencia por año
   */
  async deleteAttendanceByYear(year: number): Promise<{ success: boolean; deleted: number; error?: string }> {
    try {
      const db = this.getDb();
      let deleted = 0;

      const coursesSnapshot = await getDocs(collection(db, 'courses'));
      
      for (const courseDoc of coursesSnapshot.docs) {
        const attRef = collection(db, `courses/${courseDoc.id}/attendance`);
        const q = query(attRef, where('year', '==', year));
        const attSnapshot = await getDocs(q);
        
        const batch = writeBatch(db);
        attSnapshot.forEach(doc => {
          batch.delete(doc.ref);
          deleted++;
        });
        
        if (attSnapshot.size > 0) {
          await batch.commit();
        }
      }

      return { success: true, deleted };
    } catch (error: any) {
      console.error('Error eliminando asistencia:', error);
      return { success: false, deleted: 0, error: error.message };
    }
  }

  // ==================== ACTIVITIES ====================

  /**
   * Guarda actividades (batch con límite de 100 por lote)
   */
  async saveActivities(activities: ActivityRecord[]): Promise<{ success: boolean; error?: string }> {
    try {
      const db = this.getDb();
      const BATCH_SIZE = 100; // Reducido para evitar "Transaction too big"
      let processed = 0;

      // Dividir en lotes pequeños
      for (let i = 0; i < activities.length; i += BATCH_SIZE) {
        const batch = writeBatch(db);
        const chunk = activities.slice(i, i + BATCH_SIZE);

        for (const activity of chunk) {
          const courseId = activity.courseId || 'sin_curso';
          const actRef = doc(db, `courses/${courseId}/activities`, activity.id);
          
          const firestoreActivity = this.toFirestoreActivity(activity);
          batch.set(actRef, firestoreActivity, { merge: true });
        }

        await batch.commit();
        processed += chunk.length;
        console.log(`✅ Guardadas ${processed}/${activities.length} actividades`);
      }

      return { success: true };
    } catch (error: any) {
      console.error('Error guardando actividades:', error);
      return { success: false, error: error.message };
    }
  }

  // ==================== CONVERSIONES ====================

  private toFirestoreGrade(grade: GradeRecord): DocumentData {
    return {
      ...grade,
      gradedAt: Timestamp.fromDate(new Date(grade.gradedAt)),
      createdAt: Timestamp.fromDate(new Date(grade.createdAt)),
      updatedAt: Timestamp.fromDate(new Date(grade.updatedAt)),
    };
  }

  private fromFirestoreGrade(data: DocumentData): GradeRecord {
    return {
      ...data,
      gradedAt: data.gradedAt?.toDate?.()?.toISOString() || data.gradedAt,
      createdAt: data.createdAt?.toDate?.()?.toISOString() || data.createdAt,
      updatedAt: data.updatedAt?.toDate?.()?.toISOString() || data.updatedAt,
    } as GradeRecord;
  }

  private toFirestoreAttendance(record: AttendanceRecord): DocumentData {
    return {
      ...record,
      date: Timestamp.fromDate(new Date(record.date)),
      createdAt: Timestamp.fromDate(new Date(record.createdAt)),
      updatedAt: Timestamp.fromDate(new Date(record.updatedAt)),
    };
  }

  private fromFirestoreAttendance(data: DocumentData): AttendanceRecord {
    return {
      ...data,
      date: data.date?.toDate?.()?.toISOString() || data.date,
      createdAt: data.createdAt?.toDate?.()?.toISOString() || data.createdAt,
      updatedAt: data.updatedAt?.toDate?.()?.toISOString() || data.updatedAt,
    } as AttendanceRecord;
  }

  private toFirestoreActivity(activity: ActivityRecord): DocumentData {
    return {
      ...activity,
      createdAt: Timestamp.fromDate(new Date(activity.createdAt)),
      startAt: activity.startAt ? Timestamp.fromDate(new Date(activity.startAt)) : null,
      openAt: activity.openAt ? Timestamp.fromDate(new Date(activity.openAt)) : null,
      dueDate: activity.dueDate ? Timestamp.fromDate(new Date(activity.dueDate)) : null,
    };
  }

  /**
   * Obtiene estadísticas de uso
   */
  async getStats(): Promise<{
    grades: number;
    attendance: number;
    activities: number;
  }> {
    try {
      const db = this.getDb();
      let grades = 0, attendance = 0, activities = 0;

      const coursesSnapshot = await getDocs(collection(db, 'courses'));
      
      for (const courseDoc of coursesSnapshot.docs) {
        const gradesSnap = await getDocs(collection(db, `courses/${courseDoc.id}/grades`));
        const attSnap = await getDocs(collection(db, `courses/${courseDoc.id}/attendance`));
        const actSnap = await getDocs(collection(db, `courses/${courseDoc.id}/activities`));
        
        grades += gradesSnap.size;
        attendance += attSnap.size;
        activities += actSnap.size;
      }

      return { grades, attendance, activities };
    } catch (error) {
      console.error('Error obteniendo estadísticas:', error);
      return { grades: 0, attendance: 0, activities: 0 };
    }
  }

  // ==================== MÉTODOS ADICIONALES PARA COMPATIBILIDAD ====================

  /**
   * Inserta calificaciones con callback de progreso
   */
  async insertGrades(grades: GradeRecord[], onProgress?: (progress: any) => void): Promise<{ success: boolean; error?: string }> {
    return this.saveGrades(grades);
  }

  /**
   * Cuenta calificaciones por año
   */
  async countGradesByYear(year: number): Promise<number> {
    const grades = await this.getGradesByYear(year);
    return grades.length;
  }

  /**
   * Cuenta todas las calificaciones
   */
  async countAllGrades(): Promise<number> {
    const stats = await this.getStats();
    return stats.grades;
  }

  /**
   * Limpia todos los datos
   */
  async clearAllData(): Promise<{ success: boolean; error?: string }> {
    try {
      const db = this.getDb();
      const coursesSnapshot = await getDocs(collection(db, 'courses'));
      
      for (const courseDoc of coursesSnapshot.docs) {
        const batch = writeBatch(db);
        
        // Eliminar grades
        const gradesSnap = await getDocs(collection(db, `courses/${courseDoc.id}/grades`));
        gradesSnap.forEach(doc => batch.delete(doc.ref));
        
        // Eliminar attendance
        const attSnap = await getDocs(collection(db, `courses/${courseDoc.id}/attendance`));
        attSnap.forEach(doc => batch.delete(doc.ref));
        
        // Eliminar activities
        const actSnap = await getDocs(collection(db, `courses/${courseDoc.id}/activities`));
        actSnap.forEach(doc => batch.delete(doc.ref));
        
        await batch.commit();
      }
      
      return { success: true };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }

  /**
   * Inserta registros de asistencia con callback de progreso
   */
  async insertAttendance(records: AttendanceRecord[], onProgress?: (progress: any) => void): Promise<{ success: boolean; error?: string }> {
    return this.saveAttendance(records);
  }

  /**
   * Cuenta registros de asistencia por año
   */
  async countAttendanceByYear(year: number): Promise<number> {
    const records = await this.getAttendanceByYear(year);
    return records.length;
  }

  /**
   * Cuenta todos los registros de asistencia
   */
  async countAllAttendance(): Promise<number> {
    const stats = await this.getStats();
    return stats.attendance;
  }

  /**
   * Inserta actividades con callback de progreso
   */
  async insertActivities(activities: ActivityRecord[], onProgress?: (progress: any) => void): Promise<{ success: boolean; error?: string }> {
    return this.saveActivities(activities);
  }
}

// Instancia singleton
export const firestoreDB = FirestoreDatabaseService.instance();
