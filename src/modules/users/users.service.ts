import {
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { User } from './entities/user.entity.js';
import { Pond } from '../ponds/entities/pond.entity.js';
import { PondFarmerAssignment } from '../ponds/entities/pond-farmer-assignment.entity.js';
import { EntityManager, FindOptionsWhere, ILike, Not, Repository } from 'typeorm';
import { UpdateProfileDto } from './dto/update-profile.dto.js';
import { AdminUpdateUserDto } from './dto/admin-update-user.dto.js';
import { CreateUserDto } from './dto/create-user.dto.js';
import { FindUsersQueryDto } from './dto/find-users-query.dto.js';
import * as bcrypt from 'bcrypt';
import { Role } from '../../common/enums/role.enum.js';
import { LoginLockoutService } from '../../common/redis/login-lockout.service.js';
import {
  AdminSanitizedUser,
  sanitizeUser as sanitizeUserUtil,
  sanitizeUserForAdmin as sanitizeUserForAdminUtil,
  SanitizedUser,
} from '../../common/utils/sanitize-user.util.js';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @Optional()
    private readonly loginLockoutService?: LoginLockoutService,
    @Optional()
    @InjectRepository(Pond)
    private readonly pondRepository?: Repository<Pond>,
    @Optional()
    @InjectRepository(PondFarmerAssignment)
    private readonly assignmentRepository?: Repository<PondFarmerAssignment>,
  ) {}

  private async managerOwnsPond(managerId: string, pondId: string): Promise<boolean> {
    if (!this.pondRepository) {
      throw new ForbiddenException('Không thể xác minh phạm vi trang trại của MANAGER!');
    }
    return this.pondRepository
      .createQueryBuilder('pond')
      .innerJoin('pond.farm', 'farm')
      .where('pond.pondId = :pondId', { pondId })
      .andWhere('farm.ownerId = :managerId', { managerId })
      .getExists();
  }

  /** Managers may operate only on users attached to farms they own. */
  async assertManagerCanManageUser(managerId: string, target: User): Promise<void> {
    if (target.role === Role.ADMIN) {
      throw new ForbiddenException('MANAGER không được thay đổi tài khoản ADMIN!');
    }
    if (!this.pondRepository) {
      throw new ForbiddenException('Không thể xác minh phạm vi trang trại của MANAGER!');
    }
    const hasScope = await this.pondRepository
      .createQueryBuilder('pond')
      .innerJoin('pond.farm', 'farm')
      .leftJoin('pond.farmerAssignments', 'assignment')
      .where('farm.ownerId = :managerId', { managerId })
      .andWhere('(pond.userId = :targetId OR assignment.farmerId = :targetId)', {
        targetId: target.userId,
      })
      .getExists();
    if (!hasScope) {
      throw new ForbiddenException('MANAGER chỉ được quản lý người dùng trong các trang trại do mình phụ trách!');
    }
  }

  async assertManagementAuthority(actorId: string, targetId?: string, requestedRole?: Role): Promise<Role> {
    if (!actorId || !this.loginLockoutService) {
      throw new ForbiddenException('Không có quyền thực hiện thao tác quản trị!');
    }
    const actor = await this.findById(actorId);
    if (!actor || !actor.isActive || actor.isLocked ||
        (actor.role !== Role.ADMIN && actor.role !== Role.MANAGER) ||
        (await this.loginLockoutService.getState(actor.userId)).pendingManual) {
      throw new ForbiddenException('Không có quyền thực hiện thao tác quản trị!');
    }
    if (actor.role === Role.MANAGER) {
      if (requestedRole === Role.ADMIN) {
        throw new ForbiddenException('MANAGER không được cấp quyền ADMIN!');
      }
      if (targetId) {
        const target = await this.findById(targetId);
        if (!target) {
          throw new NotFoundException('Không tìm thấy người dùng!');
        }
        await this.assertManagerCanManageUser(actor.userId, target);
      }
    }
    return actor.role;
  }

  async unlockUser(
    actorId: string,
    targetId: string,
    _reason: string,
  ): Promise<{ message: string; userId: string }> {
    actorId = actorId.toLowerCase();
    targetId = targetId.toLowerCase();
    if (actorId === targetId) {
      throw new ForbiddenException('Không được tự mở khóa tài khoản của chính mình!');
    }
    if (!this.loginLockoutService) {
      throw new InternalServerErrorException('Dịch vụ kiểm tra khóa chưa sẵn sàng!');
    }
    const lockout = this.loginLockoutService;
    return lockout.withUsersLock(
      [actorId, targetId],
      async (users, manager, afterCommit) => {
        const actor = users.get(actorId);
        const target = users.get(targetId);
        if (!actor || !actor.isActive || actor.isLocked) {
          throw new ForbiddenException('Không có quyền mở khóa tài khoản này!');
        }
        const actorState = await lockout.getState(actorId);
        if (actorState.pendingManual) {
          throw new ForbiddenException('Không có quyền mở khóa tài khoản này!');
        }
        if (actor.role !== Role.ADMIN && actor.role !== Role.MANAGER) {
          throw new ForbiddenException('Không có quyền mở khóa tài khoản này!');
        }
        if (!target) {
          throw new NotFoundException('Không tìm thấy người dùng!');
        }
        if (actor.role === Role.MANAGER) {
          await this.assertManagerCanManageUser(actor.userId, target);
        }
        if (target.isLocked) {
          await manager.update(User, { userId: targetId }, {
            isLocked: false,
          });
        }
        // Sessions revoked on lock remain revoked; only a new login is permitted.
        afterCommit(() => lockout.resetLoginFailureState(targetId, 'MANUAL_UNLOCK', true));
        return { message: 'Mở khóa tài khoản thành công!', userId: targetId };
      },
    );
  }

  // Loại bỏ các trường nhạy cảm trước khi trả về client
  sanitizeUser(user: User): SanitizedUser<User> {
    return sanitizeUserUtil(user);
  }

  sanitizeUserForAdmin(user: User): AdminSanitizedUser<User> {
    return sanitizeUserForAdminUtil(user);
  }

  // Tìm người dùng theo số điện thoại
  async findByPhoneNumber(
    phoneNumber: string,
    selectPassword = false,
  ): Promise<User | null> {
    if (selectPassword) {
      return this.usersRepository
        .createQueryBuilder('user')
        .addSelect('user.passwordHash')
        .where('user.phoneNumber = :phoneNumber', { phoneNumber })
        .getOne();
    }
    return this.usersRepository.findOne({
      where: {
        phoneNumber,
      },
    });
  }

  // Tìm người dùng theo email
  async findByEmail(email: string): Promise<User | null> {
    return this.usersRepository.findOne({
      where: {
        email,
      },
    });
  }

  // Lookup normalized recovery email without changing existing registration lookups.
  async findByNormalizedEmail(email: string): Promise<User | null> {
    const matches = await this.usersRepository
      .createQueryBuilder('user')
      .where('LOWER(TRIM(user.email)) = :email', { email: email.trim().toLowerCase() })
      .take(2)
      .getMany();
    // Legacy case-sensitive unique constraints can contain ambiguous addresses.
    return matches.length === 1 ? matches[0] : null;
  }

  // Tìm người dùng theo ID
  async findById(
    userId: string,
    selectPassword = false,
  ): Promise<User | null> {
    if (selectPassword) {
      return this.usersRepository
        .createQueryBuilder('user')
        .addSelect('user.passwordHash')
        .where('user.userId = :userId', { userId })
        .getOne();
    }
    return this.usersRepository.findOne({
      where: {
        userId,
      },
    });
  }

  // Lấy danh sách tất cả người dùng (hỗ trợ tìm kiếm, lọc theo vai trò, phân trang)
  async findAll(query: FindUsersQueryDto, actorId?: string, actorRole?: Role): Promise<{
    data: AdminSanitizedUser<User>[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const { page = 1, limit = 10, search, role } = query;
    const skip = (page - 1) * limit;

    if (actorRole === Role.MANAGER) {
      if (!actorId || !this.pondRepository) {
        throw new ForbiddenException('Không thể xác minh phạm vi trang trại của MANAGER!');
      }
      const qb = this.usersRepository
        .createQueryBuilder('account')
        .where('account.role != :adminRole', { adminRole: Role.ADMIN })
        .andWhere(
          `EXISTS (
            SELECT 1
            FROM pond scoped_pond
            INNER JOIN farms scoped_farm ON scoped_farm.farm_id = scoped_pond.farm_id
            LEFT JOIN pond_farmer_assignments scoped_assignment ON scoped_assignment.pond_id = scoped_pond.pond_id
            WHERE scoped_farm.owner_id = :actorId
              AND (scoped_pond.user_id = account.user_id OR scoped_assignment.farmer_id = account.user_id)
          )`,
          { actorId },
        );
      if (search) {
        qb.andWhere(
          '(account.fullName ILIKE :search OR account.phoneNumber ILIKE :search OR account.email ILIKE :search)',
          { search: `%${search}%` },
        );
      }
      if (role) qb.andWhere('account.role = :role', { role });
      const [users, total] = await qb
        .orderBy('account.fullName', 'ASC')
        .skip(skip)
        .take(limit)
        .getManyAndCount();
      return {
        data: users.map((u) => this.sanitizeUserForAdmin(u)),
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }

    let where: FindOptionsWhere<User>[] | FindOptionsWhere<User> = {};

    if (search) {
      where = [
        {
          fullName: ILike(`%${search}%`),
          ...(role ? { role } : {}),
        },
        {
          phoneNumber: ILike(`%${search}%`),
          ...(role ? { role } : {}),
        },
        {
          email: ILike(`%${search}%`),
          ...(role ? { role } : {}),
        },
      ];
    } else if (role) {
      where = { role };
    }

    const [users, total] = await this.usersRepository.findAndCount({
      where,
      order: { fullName: 'ASC' },
      skip,
      take: limit,
    });

    return {
      data: users.map((u) => this.sanitizeUserForAdmin(u)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  // Tăng tokenVersion trong DB, nếu tokenVersion ở DB khác với ở JWT thì bị logout
  async incrementTokenVersion(
    userId: string,
    manager?: EntityManager,
  ): Promise<number> {
    const repo = manager ? manager.getRepository(User) : this.usersRepository;

    const result = await repo.increment({ userId }, 'tokenVersion', 1);

    if (result.affected === 0) {
      throw new NotFoundException('Không tìm thấy người dùng!');
    }

    const updatedUser = await repo.findOne({
      where: { userId },
    });

    if (!updatedUser) {
      throw new NotFoundException('Không tìm thấy người dùng!');
    }

    return updatedUser.tokenVersion;
  }

  // Đổi mật khẩu
  async updatePassword(
    userId: string,
    passwordHash: string,
    manager?: EntityManager,
  ): Promise<void> {
    const repo = manager ? manager.getRepository(User) : this.usersRepository;
    const result = await repo.update(
      { userId },
      { passwordHash, mustChangePassword: false },
    );
    if (result.affected === 0) {
      throw new NotFoundException('Không tìm thấy người dùng!');
    }
  }

  // Tạo người dùng mới (internal / auth)
  async createUser(
    userData: Partial<User>,
    manager?: EntityManager,
  ): Promise<User> {
    const repo = manager ? manager.getRepository(User) : this.usersRepository;
    const newUser = repo.create(userData);
    try {
      return await repo.save(newUser);
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException(
          'Số điện thoại hoặc email này đã được sử dụng bởi tài khoản khác!',
        );
      }
      throw error;
    }
  }

  // Quản trị viên tạo người dùng mới
  async createUserByAdmin(
    dto: CreateUserDto,
    actorId?: string,
  ): Promise<SanitizedUser<User>> {
    const actorRole = actorId
      ? await this.assertManagementAuthority(actorId, undefined, dto.role)
      : undefined;
    if (actorRole === Role.MANAGER) {
      const requestedRole = dto.role ?? Role.FARMER;
      if (requestedRole !== Role.FARMER) {
        throw new ForbiddenException('MANAGER chỉ được tạo tài khoản FARMER trong trang trại của mình!');
      }
      if (!dto.pondId || !this.assignmentRepository || !(await this.managerOwnsPond(actorId!, dto.pondId))) {
        throw new ForbiddenException('MANAGER phải chọn một ao nuôi thuộc trang trại mình phụ trách khi tạo FARMER!');
      }
    } else if (!actorId && dto.role === Role.ADMIN) {
      throw new ForbiddenException('Thiếu quyền cấp tài khoản ADMIN!');
    }
    const existing = await this.findByPhoneNumber(dto.phoneNumber);
    if (existing) {
      throw new ConflictException('Số điện thoại này đã được đăng ký!');
    }

    if (dto.email) {
      const existingEmail = await this.findByEmail(dto.email);
      if (existingEmail) {
        throw new ConflictException(
          'Email này đã được sử dụng bởi tài khoản khác!',
        );
      }
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);
    const newUser = this.usersRepository.create({
      fullName: dto.fullName,
      phoneNumber: dto.phoneNumber,
      passwordHash,
      email: dto.email || null,
      gender: dto.gender || null,
      dateOfBirth: dto.dateOfBirth || null,
      role: dto.role ?? Role.FARMER,
      mustChangePassword: dto.mustChangePassword ?? false,
    });

    try {
      const savedUser = await this.usersRepository.save(newUser);
      if (actorRole === Role.MANAGER && dto.pondId) {
        await this.assignmentRepository!.save(
          this.assignmentRepository!.create({
            pondId: dto.pondId,
            farmerId: savedUser.userId,
          }),
        );
      }
      return this.sanitizeUser(savedUser);
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException(
          'Số điện thoại hoặc email này đã được sử dụng bởi tài khoản khác!',
        );
      }
      throw error;
    }
  }

  // Người dùng cập nhật thông tin cá nhân (Profile)
  async updateProfile(
    userId: string,
    updateProfileDto: UpdateProfileDto,
  ): Promise<SanitizedUser<User>> {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng!');
    }

    // Nếu thay đổi số điện thoại, kiểm tra xem số mới đã tồn tại chưa
    if (
      updateProfileDto.phoneNumber &&
      updateProfileDto.phoneNumber !== user.phoneNumber
    ) {
      const existing = await this.findByPhoneNumber(
        updateProfileDto.phoneNumber,
      );
      if (existing && existing.userId !== userId) {
        throw new ConflictException(
          'Số điện thoại này đã được sử dụng bởi tài khoản khác!',
        );
      }
      user.phoneNumber = updateProfileDto.phoneNumber;
    }

    if (updateProfileDto.fullName !== undefined) {
      user.fullName = updateProfileDto.fullName;
    }

    // Nếu thay đổi email, kiểm tra xem email mới đã tồn tại chưa
    if (updateProfileDto.email !== undefined) {
      if (updateProfileDto.email && updateProfileDto.email !== user.email) {
        const existingEmail = await this.findByEmail(updateProfileDto.email);
        if (existingEmail && existingEmail.userId !== userId) {
          throw new ConflictException(
            'Email này đã được sử dụng bởi tài khoản khác!',
          );
        }
        user.email = updateProfileDto.email;
      } else if (!updateProfileDto.email) {
        user.email = null;
      }
    }

    if (updateProfileDto.gender !== undefined) {
      user.gender = updateProfileDto.gender;
    }

    if (updateProfileDto.dateOfBirth !== undefined) {
      user.dateOfBirth = updateProfileDto.dateOfBirth || null;
    }

    try {
      // Write only profile fields. A stale User entity must never overwrite a
      // concurrent durable lock or tokenVersion increment.
      const patch: Partial<User> = {};
      for (const field of ['phoneNumber', 'fullName', 'email', 'gender', 'dateOfBirth'] as const) {
        if (updateProfileDto[field] !== undefined) {
          (patch as Record<string, unknown>)[field] = user[field];
        }
      }
      if (Object.keys(patch).length > 0) {
        const result = await this.usersRepository.update({ userId }, patch);
        if (result.affected === 0) {
          throw new NotFoundException('Không tìm thấy người dùng!');
        }
      }
      const updatedUser = await this.findById(userId);
      if (!updatedUser) {
        throw new NotFoundException('Không tìm thấy người dùng!');
      }
      return this.sanitizeUser(updatedUser);
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException(
          'Số điện thoại hoặc email này đã được sử dụng bởi tài khoản khác!',
        );
      }
      throw error;
    }
  }

  // Cập nhật FCM token để nhận thông báo đẩy
  async updateFcmToken(
    userId: string,
    fcmToken: string | null,
  ): Promise<{ message: string }> {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng!');
    }

    await this.usersRepository.update({ userId }, { fcmToken });
    return { message: 'Cập nhật FCM Token thành công!' };
  }

  // Quản trị viên cập nhật thông tin/trạng thái tài khoản người dùng
  async adminUpdateUser(
    userId: string,
    adminUpdateUserDto: AdminUpdateUserDto,
    actorId?: string,
  ): Promise<SanitizedUser<User>> {
    const actorRole = actorId
      ? await this.assertManagementAuthority(actorId, userId, adminUpdateUserDto.role)
      : undefined;
    if (!actorId && adminUpdateUserDto.role === Role.ADMIN) {
      throw new ForbiddenException('Thiếu quyền cấp tài khoản ADMIN!');
    }
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng!');
    }

    let shouldInvalidateTokens = false;

    // Nếu thay đổi số điện thoại
    if (
      adminUpdateUserDto.phoneNumber &&
      adminUpdateUserDto.phoneNumber !== user.phoneNumber
    ) {
      const existing = await this.findByPhoneNumber(
        adminUpdateUserDto.phoneNumber,
      );
      if (existing && existing.userId !== userId) {
        throw new ConflictException(
          'Số điện thoại này đã được sử dụng bởi tài khoản khác!',
        );
      }
      user.phoneNumber = adminUpdateUserDto.phoneNumber;
    }

    if (adminUpdateUserDto.fullName !== undefined) {
      user.fullName = adminUpdateUserDto.fullName;
    }

    // Nếu thay đổi email
    if (adminUpdateUserDto.email !== undefined) {
      if (adminUpdateUserDto.email && adminUpdateUserDto.email !== user.email) {
        const existingEmail = await this.findByEmail(adminUpdateUserDto.email);
        if (existingEmail && existingEmail.userId !== userId) {
          throw new ConflictException(
            'Email này đã được sử dụng bởi tài khoản khác!',
          );
        }
        user.email = adminUpdateUserDto.email;
      } else if (!adminUpdateUserDto.email) {
        user.email = null;
      }
    }

    if (adminUpdateUserDto.gender !== undefined) {
      user.gender = adminUpdateUserDto.gender;
    }

    if (adminUpdateUserDto.dateOfBirth !== undefined) {
      user.dateOfBirth = adminUpdateUserDto.dateOfBirth || null;
    }

    if (adminUpdateUserDto.mustChangePassword !== undefined) {
      user.mustChangePassword = adminUpdateUserDto.mustChangePassword;
    }

    if (
      adminUpdateUserDto.role !== undefined &&
      adminUpdateUserDto.role !== user.role
    ) {
      user.role = adminUpdateUserDto.role;
      shouldInvalidateTokens = true;
    }

    if (
      adminUpdateUserDto.isActive !== undefined &&
      adminUpdateUserDto.isActive !== user.isActive
    ) {
      user.isActive = adminUpdateUserDto.isActive;
      if (!adminUpdateUserDto.isActive) {
        shouldInvalidateTokens = true;
      }
    }

    try {
      // UPDATE serializes with the User row locks held by login/unlock, and
      // targets only requested fields so stale entities cannot reopen a lock.
      const patch: Record<string, unknown> = {};
      for (const field of ['phoneNumber', 'fullName', 'email', 'gender', 'dateOfBirth',
        'mustChangePassword', 'role', 'isActive'] as const) {
        if (adminUpdateUserDto[field] !== undefined) {
          patch[field] = user[field];
        }
      }
      if (shouldInvalidateTokens) {
        patch.tokenVersion = () => '"token_version" + 1';
      }
      if (Object.keys(patch).length > 0) {
        const result = await this.usersRepository.update(
          actorRole === Role.MANAGER ? { userId, role: Not(Role.ADMIN) } : { userId },
          patch,
        );
        if (result.affected === 0) {
          const currentTarget = await this.findById(userId);
          if (actorRole === Role.MANAGER && currentTarget?.role === Role.ADMIN) {
            throw new ForbiddenException('MANAGER không được thay đổi tài khoản ADMIN!');
          }
          throw new NotFoundException('Không tìm thấy người dùng!');
        }
      }
      const savedUser = await this.findById(userId);
      if (!savedUser) {
        throw new NotFoundException('Không tìm thấy người dùng!');
      }
      return this.sanitizeUser(savedUser);
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException(
          'Số điện thoại hoặc email này đã được sử dụng bởi tài khoản khác!',
        );
      }
      throw error;
    }
  }

  // Quản trị viên xóa người dùng
  async deleteUser(userId: string, actorId: string): Promise<{ message: string }> {
    const actorRole = await this.assertManagementAuthority(actorId, userId);
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng!');
    }

    const result = await this.usersRepository.delete(
      actorRole === Role.MANAGER ? { userId, role: Not(Role.ADMIN) } : { userId },
    );
    if (result.affected === 0) {
      const currentTarget = await this.findById(userId);
      if (actorRole === Role.MANAGER && currentTarget?.role === Role.ADMIN) {
        throw new ForbiddenException('MANAGER không được xóa tài khoản ADMIN!');
      }
      throw new NotFoundException('Không tìm thấy người dùng!');
    }
    return { message: 'Xóa người dùng thành công!' };
  }
}
