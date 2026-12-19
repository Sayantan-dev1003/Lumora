import { Server, Socket } from 'socket.io';
import http from 'http';
import { verifyToken } from '../utils/jwt';
import prisma from '../config/db';
import { CLIENT_URL } from '../config/env';

let io: Server;

export const initSocket = (httpServer: http.Server) => {
  io = new Server(httpServer, {
    cors: {
      origin: CLIENT_URL,
      credentials: true,
    },
  });

  io.use(async (socket, next) => {
    try {
      const cookieHeader = socket.handshake.headers.cookie;
      if (!cookieHeader) {
        return next(new Error('Authentication error: No cookie provided'));
      }

      const token = cookieHeader
        .split('; ')
        .find((row) => row.startsWith('token='))
        ?.split('=')[1];

      if (!token) {
        return next(new Error('Authentication error: No token found'));
      }

      const decoded = verifyToken(token);
      if (!decoded || !decoded.userId) {
        return next(new Error('Authentication error: Invalid token'));
      }

      socket.data.userId = decoded.userId;
      next();
    } catch (error) {
      next(new Error('Authentication error'));
    }
  });

  io.on('connection', (socket: Socket) => {
    console.log(`User connected: ${socket.data.userId}`);

    socket.on(
      'join_board',
      async (
        data: unknown,
        acknowledge?: (result: { ok: boolean; error?: string }) => void
      ) => {
        const boardId =
          typeof data === 'object' && data !== null && 'boardId' in data
            ? (data as { boardId?: unknown }).boardId
            : undefined;

        if (typeof boardId !== 'string' || boardId.trim().length === 0 || boardId.length > 128) {
          acknowledge?.({ ok: false, error: 'invalid_board_id' });
          return;
        }

        try {
          const userId = socket.data.userId;
          const member = await prisma.boardMember.findFirst({
            where: { userId, boardId },
            select: { id: true },
          });

          if (!member) {
            acknowledge?.({ ok: false, error: 'not_a_board_member' });
            return;
          }

          await socket.join(boardId);
          acknowledge?.({ ok: true });
        } catch (error) {
          console.error('Error joining board:', error);
          acknowledge?.({ ok: false, error: 'join_failed' });
        }
      }
    );

    // A client may leave only its own socket from a room. No membership lookup
    // is needed for leaving: this cannot grant access or affect other sockets.
    socket.on(
      'leave_board',
      async (
        data: unknown,
        acknowledge?: (result: { ok: boolean; error?: string }) => void
      ) => {
        const boardId =
          typeof data === 'object' && data !== null && 'boardId' in data
            ? (data as { boardId?: unknown }).boardId
            : undefined;

        if (typeof boardId !== 'string' || boardId.trim().length === 0 || boardId.length > 128) {
          acknowledge?.({ ok: false, error: 'invalid_board_id' });
          return;
        }

        try {
          await socket.leave(boardId);
          acknowledge?.({ ok: true });
        } catch (error) {
          console.error('Error leaving board:', error);
          acknowledge?.({ ok: false, error: 'leave_failed' });
        }
      }
    );

    socket.on('disconnect', () => {
      console.log('User disconnected');
    });
  });

  return io;
};

export const getIO = () => {
  if (!io) {
    if (process.env.NODE_ENV === 'test') {
      // Return a dummy object for testing to prevent 500 errors
      return {
        to: () => ({
          emit: () => { }
        })
      } as any;
    }
    throw new Error('Socket.io not initialized!');
  }
  return io;
};
