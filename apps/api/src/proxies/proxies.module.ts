import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module';
import { ProxiesController } from './proxies.controller';
import { ProxiesService } from './proxies.service';

@Module({
  imports: [AccountsModule],
  controllers: [ProxiesController],
  providers: [ProxiesService],
})
export class ProxiesModule {}
