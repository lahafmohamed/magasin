import { Request, Response } from 'express';
import { AdminUserService } from '../services/AdminUserService';
import { AuthRequest } from '../middleware/auth';
import { logger } from '../utils/logger';
import { businessStatusOf, respondWithError } from '../utils/errors';

export class AdminUserController {
  static async getUsers(req: Request, res: Response): Promise<void> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      const { users, total } = await AdminUserService.getAllUsers(page, limit);

      res.json({
        success: true,
        data: users,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
        },
      });
    } catch (error) {
      logger.error({ err: error }, 'Error fetching users');
      res.status(500).json({ success: false, error: 'Erreur interne du serveur' });
    }
  }

  static async getRoles(req: Request, res: Response): Promise<void> {
    try {
      const roles = await AdminUserService.getRoles();
      res.json({ success: true, data: roles });
    } catch (error) {
      logger.error({ err: error }, 'Error fetching roles');
      res.status(500).json({ success: false, error: 'Erreur interne' });
    }
  }

  static async createUser(req: Request, res: Response): Promise<void> {
    try {
      const { username, password, role_id } = req.body;
      if (!username || !password || !role_id) {
        res.status(400).json({ success: false, error: 'Saisissez l’identifiant, le mot de passe et le rôle.' });
        return;
      }

      const user = await AdminUserService.createUser(req.body, (req as AuthRequest).user?.id, req);
      res.status(201).json({ success: true, data: user, message: 'Utilisateur créé avec succès' });
    } catch (error: any) {
      if (businessStatusOf(error)) {
        respondWithError(res, error, 'Error creating user');
        return;
      }
      logger.error({ err: error }, 'Error creating user');
      if (error.code === '23505') { // unique violation
        res.status(409).json({ success: false, error: "Ce nom d'utilisateur existe déjà" });
        return;
      }
      res.status(500).json({ success: false, error: "Erreur lors de la création de l'utilisateur" });
    }
  }

  static async updateUser(req: Request, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id);
      await AdminUserService.updateUser(id, req.body, (req as AuthRequest).user?.id, req);
      res.json({ success: true, message: 'Utilisateur mis à jour avec succès' });
    } catch (error) {
      if (businessStatusOf(error)) {
        respondWithError(res, error, 'Error updating user');
        return;
      }
      logger.error({ err: error }, 'Error updating user');
      res.status(500).json({ success: false, error: "Erreur lors de la mise à jour de l'utilisateur" });
    }
  }

}
