/**
 * Sistema de eventos para sincronización de datos entre componentes
 * Permite notificar cambios en calificaciones, asistencia, etc.
 */

type DataEventType = 
  | 'grades-updated'
  | 'attendance-updated'
  | 'activities-updated'
  | 'users-updated'
  | 'courses-updated';

type EventCallback = (data?: any) => void;

class DataSyncEvents {
  private listeners: Map<DataEventType, Set<EventCallback>> = new Map();

  /**
   * Suscribirse a un tipo de evento
   */
  on(eventType: DataEventType, callback: EventCallback): () => void {
    if (!this.listeners.has(eventType)) {
      this.listeners.set(eventType, new Set());
    }
    
    this.listeners.get(eventType)!.add(callback);
    
    // Retornar función de cleanup
    return () => {
      this.off(eventType, callback);
    };
  }

  /**
   * Desuscribirse de un evento
   */
  off(eventType: DataEventType, callback: EventCallback): void {
    const callbacks = this.listeners.get(eventType);
    if (callbacks) {
      callbacks.delete(callback);
    }
  }

  /**
   * Emitir un evento a todos los suscriptores
   */
  emit(eventType: DataEventType, data?: any): void {
    const callbacks = this.listeners.get(eventType);
    if (callbacks) {
      console.log(`🔔 [DataSync] Emitiendo evento: ${eventType}`, data ? `con datos: ${JSON.stringify(data).slice(0, 100)}...` : '');
      callbacks.forEach(callback => {
        try {
          callback(data);
        } catch (error) {
          console.error(`❌ Error en callback de ${eventType}:`, error);
        }
      });
    } else {
      console.log(`📭 [DataSync] Sin suscriptores para: ${eventType}`);
    }
  }

  /**
   * Limpiar todos los listeners (útil para testing)
   */
  clear(): void {
    this.listeners.clear();
  }

  /**
   * Obtener número de suscriptores para un evento
   */
  getListenerCount(eventType: DataEventType): number {
    return this.listeners.get(eventType)?.size || 0;
  }
}

// Instancia global singleton
export const dataSyncEvents = new DataSyncEvents();

// Exportar al window para debugging en consola del navegador
if (typeof window !== 'undefined') {
  (window as any).dataSyncEvents = dataSyncEvents;
  console.log('🔔 [DataSync] Sistema de eventos disponible en window.dataSyncEvents');
}

// Helper functions para emitir eventos comunes
export const notifyGradesUpdated = (data?: { year?: number; count?: number }) => {
  dataSyncEvents.emit('grades-updated', data);
};

export const notifyAttendanceUpdated = (data?: { year?: number; count?: number }) => {
  dataSyncEvents.emit('attendance-updated', data);
};

export const notifyActivitiesUpdated = (data?: { year?: number; count?: number }) => {
  dataSyncEvents.emit('activities-updated', data);
};

export const notifyUsersUpdated = () => {
  dataSyncEvents.emit('users-updated');
};

export const notifyCoursesUpdated = () => {
  dataSyncEvents.emit('courses-updated');
};
