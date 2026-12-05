import { Module } from '@nestjs/common';
import { AccountsController } from './accounts.controller';
import { AccountsService } from './accounts.service';
import { MoreLoginProvisioningService } from './morelogin-provisioning.service';

@Module({
  controllers: [AccountsController],
  providers: [AccountsService, MoreLoginProvisioningService],
  exports: [MoreLoginProvisioningService],
})
export class AccountsModule {}
