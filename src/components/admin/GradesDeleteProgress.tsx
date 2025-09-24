"use client";

import React, { useEffect, useMemo } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import type { UploadProgress } from "@/hooks/useGradesSQL";

type Props = {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  year: number;
  progress?: UploadProgress | null;
};

export default function GradesDeleteProgress({ open, onOpenChange, year, progress }: Props) {
  const deleteProgress = progress || null;

  const percent = useMemo(() => {
    if (!deleteProgress) return 0;
    const total = deleteProgress.total || 0;
    const current = deleteProgress.current || 0;
    if (total <= 0) return deleteProgress.phase === 'completado' ? 100 : 5;
    return Math.min(100, Math.round((current / total) * 100));
  }, [deleteProgress]);

  useEffect(() => {
    if (!open) return;
    // Autocerrar cuando la fase está completada después de un pequeño delay
    if (deleteProgress?.phase === 'completado') {
      const t = setTimeout(() => onOpenChange(false), 800);
      return () => clearTimeout(t);
    }
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        onEscapeKeyDown={() => onOpenChange(false)}
        onPointerDownOutside={() => onOpenChange(false)}
      >
        <DialogHeader>
          <DialogTitle>Eliminando datos del año {year}</DialogTitle>
        </DialogHeader>

        <div className="space-y-3">
          <div className="text-sm text-muted-foreground">
            Fase: <span className="font-medium text-foreground">{deleteProgress?.phase || '—'}</span>
          </div>
          <Progress value={percent} />
          <div className="text-xs text-muted-foreground">
            {(deleteProgress?.logs || []).slice(-5).map((l, i) => (
              <div key={i}>{l}</div>
            ))}
          </div>
          <div className="text-xs flex gap-4 text-muted-foreground">
            <span>Eliminadas: {deleteProgress?.success ?? 0}</span>
            <span>Errores: {deleteProgress?.errors ?? 0}</span>
            <span>Tiempo: {deleteProgress?.elapsedTime ? Math.round(deleteProgress.elapsedTime / 1000) + 's' : '—'}</span>
          </div>
          <div className="flex justify-end pt-2">
            <Button
              variant="outline"
              className="border-blue-300 text-blue-700 hover:bg-blue-50 hover:text-blue-800 dark:border-blue-500 dark:text-blue-300 dark:hover:bg-blue-900/40 dark:hover:text-blue-200"
              onClick={() => onOpenChange(false)}
            >
              Cerrar
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
